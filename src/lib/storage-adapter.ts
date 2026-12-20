import { StateStorage } from "zustand/middleware";
import { get, set, del } from "idb-keyval";
import { logger } from "@/lib/logger";

/**
 * 基于 idb-keyval 的异步存储适配器
 * 用于替代 localStorage，解决容量限制和主线程阻塞问题
 *
 * 包含自动迁移逻辑：
 * 如果 IndexedDB 中没有数据，尝试从 localStorage 读取并迁移
 *
 * 写入串行化：zustand persist 每次 set 都会触发一次异步 setItem。
 * 当连续多次 set（如"新建歌单 + 立即加歌"、批量导入）时，多个 IndexedDB
 * 写入事务的完成顺序不确定，较早的旧快照可能最后落盘，覆盖最新数据，
 * 导致"操作提示成功但重进页面数据丢失/为空"。用 Promise 队列保证写入
 * 严格按调用顺序执行，最终落盘的一定是最新快照。
 */
let writeQueue: Promise<void> = Promise.resolve();

function enqueueWrite(task: () => Promise<void>): Promise<void> {
  const next = writeQueue.then(task, task);
  // 单个写入失败不能阻断后续写入
  writeQueue = next.catch((error) => {
    logger.error("storage-adapter", "[Storage] queued write failed:", error);
  });
  return next;
}

export const idbStorage: StateStorage = {
  getItem: async (name: string): Promise<string | null> => {
    // 等待进行中的写入完成，避免读到半写状态
    await writeQueue;

    // 1. 尝试从 IndexedDB 读取
    const value = await get(name);
    if (value) {
      return value;
    }

    // 2. 如果 IndexedDB 为空，尝试从 localStorage 读取（迁移逻辑）
    const localValue = localStorage.getItem(name);
    if (localValue) {
      try {
        // 迁移数据到 IndexedDB（同样进入写入队列）
        await enqueueWrite(() => set(name, localValue));
        // 迁移成功后清理 localStorage
        localStorage.removeItem(name);
        return localValue;
      } catch (error) {
        logger.error(
          "storage-adapter",
          `[Storage] Failed to migrate ${name}:`,
          error
        );
        // 如果写入失败，仍返回 localStorage 的值，确保应用可用
        return localValue;
      }
    }

    return null;
  },
  setItem: (name: string, value: string): Promise<void> =>
    enqueueWrite(() => set(name, value)),
  removeItem: (name: string): Promise<void> =>
    enqueueWrite(async () => {
      await del(name);
      // 同时也清理 localStorage，确保彻底删除
      localStorage.removeItem(name);
    }),
};

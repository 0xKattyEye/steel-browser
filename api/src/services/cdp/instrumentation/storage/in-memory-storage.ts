import { LogStorage, LogQuery, LogQueryResult } from "./log-storage.interface.js";
import { BrowserEventUnion } from "../types.js";

interface StoredEvent {
  event: BrowserEventUnion;
  context: Record<string, any>;
  timestamp: Date;
}

/**
 * Simple in-memory log storage for testing or when persistence is not needed.
 * Note: This implementation does not support Parquet export.
 */
export class InMemoryStorage implements LogStorage {
  private events: StoredEvent[] = [];
  private maxEvents: number;

  constructor(maxEvents: number = 10000) {
    if (!Number.isInteger(maxEvents) || maxEvents < 0) {
      throw new RangeError("maxEvents must be a non-negative integer");
    }
    this.maxEvents = maxEvents;
  }

  async initialize(): Promise<void> {
    // No initialization needed
  }

  async write(event: BrowserEventUnion, context: Record<string, any>): Promise<void> {
    if (this.maxEvents === 0) {
      return;
    }

    this.events.push({
      event,
      context,
      timestamp: new Date(event.timestamp),
    });

    // Trim old events if we exceed the max
    if (this.events.length > this.maxEvents) {
      this.events = this.events.slice(-this.maxEvents);
    }
  }

  async writeBatch(
    events: Array<{ event: BrowserEventUnion; context: Record<string, any> }>,
  ): Promise<void> {
    for (const { event, context } of events) {
      await this.write(event, context);
    }
  }

  async query(query: LogQuery): Promise<LogQueryResult> {
    let filtered = [...this.events];

    // Apply filters
    if (query.startTime) {
      filtered = filtered.filter((e) => e.timestamp >= query.startTime!);
    }

    if (query.endTime) {
      filtered = filtered.filter((e) => e.timestamp <= query.endTime!);
    }

    if (query.eventTypes && query.eventTypes.length > 0) {
      filtered = filtered.filter((e) => query.eventTypes!.includes(e.event.type));
    }

    if (query.pageId) {
      filtered = filtered.filter((e) => e.event.pageId === query.pageId);
    }

    if (query.targetType) {
      filtered = filtered.filter((e) => e.event.targetType === query.targetType);
    }

    // Sort by timestamp descending
    filtered.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());

    const total = filtered.length;
    const limit = query.limit || 100;
    const offset = query.offset || 0;

    const events: BrowserEventUnion[] = filtered
      .slice(offset, offset + limit)
      .map((e) => ({ ...e.context, ...e.event }));

    return {
      events,
      total,
      hasMore: offset + limit < total,
    };
  }

  supportsParquetExport(): boolean {
    return false;
  }

  async exportToParquet(filePath: string, query?: LogQuery): Promise<string> {
    throw new Error("Parquet export not supported in InMemoryStorage. Use DuckDBStorage instead.");
  }

  async getStats(): Promise<{
    totalEvents: number;
    oldestEvent: Date | null;
    newestEvent: Date | null;
    sizeBytes: number;
  }> {
    let oldest = Infinity;
    let newest = -Infinity;

    for (const entry of this.events) {
      const time = entry.timestamp.getTime();
      if (Number.isNaN(time)) {
        continue;
      }
      if (time < oldest) oldest = time;
      if (time > newest) newest = time;
    }

    return {
      totalEvents: this.events.length,
      oldestEvent: oldest === Infinity ? null : new Date(oldest),
      newestEvent: newest === -Infinity ? null : new Date(newest),
      sizeBytes: JSON.stringify(this.events).length, // Approximate
    };
  }

  async clear(): Promise<void> {
    this.events = [];
  }

  async flush(): Promise<void> {
    // No-op for in-memory storage
  }

  async close(): Promise<void> {
    this.events = [];
  }
}

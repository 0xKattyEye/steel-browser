export interface ItemSignature {
  backendNodeId: number;
  text: string;
}

export interface RefEntry {
  ref: string;
  tabId: string;
  frameId: string;
  sessionKey: string;
  loaderId: string | null;
  backendNodeId: number;
  role: string;
  name: string;
  axName: string | null;
  item: ItemSignature | null;
}

interface DocumentRefs {
  tabId: string;
  sessionKey: string;
  loaderId: string;
  refs: Record<number, string | undefined>;
}

interface RefNode {
  entry: RefEntry;
  stamp: number;
  prev: RefNode | null;
  next: RefNode | null;
}

export class RefTable {
  private readonly first: number;
  private retiredBelow: number;
  private entries: Record<string, RefNode | undefined> = Object.create(null);
  private head: RefNode | null = null;
  private tail: RefNode | null = null;
  private count = 0;
  private commitStamp = 0;
  private readonly documents = new Map<string, DocumentRefs>();

  constructor(
    private readonly limit = 50_000,
    private readonly counters: { refs: number } = { refs: 1 },
  ) {
    this.first = counters.refs;
    this.retiredBelow = counters.refs;
  }

  observe(
    tabId: string,
    frameId: string,
    sessionKey: string,
    loaderId: string | null,
    isMainFrame: boolean,
  ) {
    const current = this.documents.get(frameId);
    if (current && current.sessionKey === sessionKey && current.loaderId === loaderId) {
      return;
    }
    if (isMainFrame) {
      for (const [id, document] of this.documents) {
        if (document.tabId === tabId) {
          this.documents.delete(id);
        }
      }
    }
    if (loaderId) {
      this.documents.set(frameId, {
        tabId,
        sessionKey,
        loaderId,
        refs: Object.create(null),
      });
    } else {
      this.documents.delete(frameId);
    }
  }

  reserve(entry: Omit<RefEntry, "ref">): string {
    const document = this.documents.get(entry.frameId);
    const durable =
      document && document.sessionKey === entry.sessionKey && document.loaderId === entry.loaderId
        ? document
        : undefined;
    let ref = durable?.refs[entry.backendNodeId];
    if (!ref) {
      ref = `e${this.counters.refs++}`;
      if (durable) {
        durable.refs[entry.backendNodeId] = ref;
      }
    }
    return ref;
  }

  commit(entries: RefEntry[]) {
    const stamp = ++this.commitStamp;
    const byRef = this.entries;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const ref = entry.ref;
      const existing = byRef[ref];
      if (existing !== undefined) {
        existing.entry = entry;
        existing.stamp = stamp;
        if (existing !== this.tail) {
          this.moveToTail(existing);
        }
      } else {
        const node: RefNode = {
          entry,
          stamp,
          prev: this.tail,
          next: null,
        };
        if (this.tail !== null) {
          this.tail.next = node;
        } else {
          this.head = node;
        }
        this.tail = node;
        byRef[ref] = node;
        this.count++;
      }
    }
    if (this.count > this.limit) {
      this.evict(stamp);
    }
  }

  get(ref: string): RefEntry | undefined {
    return this.entries[ref]?.entry;
  }

  missing(ref: string): "browser_restarted" | "evicted" | "unknown" {
    const number = Number(ref.slice(1));
    if (!Number.isInteger(number) || number < this.first || number >= this.counters.refs) {
      return "unknown";
    }
    return number < this.retiredBelow ? "browser_restarted" : "evicted";
  }

  retire() {
    this.entries = Object.create(null);
    this.head = null;
    this.tail = null;
    this.count = 0;
    this.documents.clear();
    this.retiredBelow = this.counters.refs;
  }

  private moveToTail(node: RefNode): void {
    const prev = node.prev;
    const next = node.next;
    if (prev !== null) {
      prev.next = next;
    } else {
      this.head = next;
    }
    if (next !== null) {
      next.prev = prev;
    }
    node.prev = this.tail;
    node.next = null;
    this.tail!.next = node;
    this.tail = node;
  }

  private evict(currentStamp: number): void {
    let node = this.head;
    while (this.count > this.limit && node !== null && node.stamp !== currentStamp) {
      const next = node.next;
      const entry = node.entry;
      delete this.entries[entry.ref];
      node.prev = null;
      node.next = null;
      this.count--;
      const document = this.documents.get(entry.frameId);
      if (document?.refs[entry.backendNodeId] === entry.ref) {
        delete document.refs[entry.backendNodeId];
      }
      node = next;
    }
    this.head = node;
    if (node !== null) {
      node.prev = null;
    } else {
      this.tail = null;
    }
  }
}

export function parseRef(target: string): string | null {
  const len = target.length;
  if (len < 2) {
    return null;
  }
  let start = 0;
  let end = len - 1;
  let first = target.charCodeAt(0);
  let last = target.charCodeAt(end);
  if (first === 32 || last === 32 || (first - 9) >>> 0 <= 4 || (last - 9) >>> 0 <= 4) {
    while (start <= end) {
      const c = target.charCodeAt(start);
      if (c === 32 || (c - 9) >>> 0 <= 4) {
        start++;
      } else {
        break;
      }
    }
    while (end >= start) {
      const c = target.charCodeAt(end);
      if (c === 32 || (c - 9) >>> 0 <= 4) {
        end--;
      } else {
        break;
      }
    }
    if (end - start < 1) {
      return null;
    }
    first = target.charCodeAt(start);
    last = target.charCodeAt(end);
  }
  if (first >= 128 || last >= 128) {
    return parseRefSlow(target);
  }
  let pos: number;
  if (first === 101) {
    pos = start + 1;
  } else if (
    first === 114 &&
    end - start >= 4 &&
    target.charCodeAt(start + 1) === 101 &&
    target.charCodeAt(start + 2) === 102 &&
    target.charCodeAt(start + 3) === 61 &&
    target.charCodeAt(start + 4) === 101
  ) {
    pos = start + 5;
  } else {
    return null;
  }
  if (pos > end) {
    return null;
  }
  for (let i = pos; i <= end; i++) {
    if ((target.charCodeAt(i) - 48) >>> 0 > 9) {
      return null;
    }
  }
  return start === 0 && pos === 1 && end === len - 1 ? target : target.slice(pos - 1, end + 1);
}

function parseRefSlow(target: string): string | null {
  const trimmed = target.trim();
  const match = trimmed.match(/^(?:ref=)?(e\d+)$/);
  return match?.[1] ?? null;
}

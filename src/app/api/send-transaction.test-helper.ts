import { AsyncLocalStorage } from "node:async_hooks";

type Message = { id?: string; sessionId?: string; attachments?: { create: object | object[] }; notes?: { create: object[] } };
type Child = { messageId?: string; data: object };
type Rows = { sessions: object[]; messages: Message[]; attachments: Child[]; notes: Child[] };

// The route must use the callback's client. A call on the global client would survive rollback, even if
// a mocked query happens to return exactly the same result. Independent tasks may run concurrently.
export function recordingClient(source: Record<string, unknown>, rows: Rows, calls: string[][], escaped: string[]) {
  const scope = new AsyncLocalStorage<string[]>();
  const wrap = (object: object, log?: string[], prefix = ""): object => new Proxy(object, {
    get(target, name) {
      const value = Reflect.get(target, name);
      const path = prefix + String(name);
      if (name === "$transaction") return log ? undefined : value;
      if (value && typeof value === "object") return wrap(value, log, path + ".");
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        const active = scope.getStore();
        if (active !== log) escaped.push(path);
        log?.push(path);
        const result = await Reflect.apply(value, target, args);
        if (path === "message.create") {
          const { data } = args[0] as { data: Message };
          const id = data.id ?? (result as { id?: string } | undefined)?.id;
          rows.messages.push({ ...data, id });
          for (const record of [data.attachments?.create ?? []].flat()) rows.attachments.push({ messageId: id, data: record });
          for (const note of data.notes?.create ?? []) rows.notes.push({ messageId: id, data: note });
        } else if (path === "message.deleteMany") {
          const { where } = args[0] as { where: { id?: string; sessionId: string } };
          if (where.id) {
            for (const table of [rows.attachments, rows.notes]) {
              for (let i = table.length - 1; i >= 0; i--) if (table[i].messageId === where.id) table.splice(i, 1);
            }
            const index = rows.messages.findIndex((m) => m.sessionId === where.sessionId && m.id === where.id);
            if (index !== -1) rows.messages.splice(index, 1);
          }
        }
        return result;
      };
    },
  });
  source.$transaction = async (fn: (tx: unknown) => unknown) => {
    const before = structuredClone(rows);
    const log: string[] = [];
    calls.push(log);
    try {
      return await scope.run(log, () => fn(wrap(source, log)));
    } catch (error) {
      for (const table of Object.keys(before) as (keyof Rows)[]) {
        const records: object[] = rows[table];
        records.splice(0, records.length, ...before[table]);
      }
      throw error;
    }
  };
  return wrap(source);
}

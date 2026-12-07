import net from "node:net";
import { PrismaPg } from "@prisma/adapter-pg";
import { describe, expect, it } from "vitest";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { isTransientError } from "./transient-errors";

// 本物の Prisma 7 + @prisma/adapter-pg を、Postgres のふりをする小さなサーバーにつなぎ、実際に投げられる例外で判定を確かめる。
// （接続の切断は Prisma の型に包まれず、pg の Error に clientVersion が付いただけで届く。生の SQL の失敗は P2010 の meta.driverAdapterError に入る。）
type Behavior =
  | { at: "startup"; action: "drop" | "hang" }
  | { at: "startup"; action: "error"; code: string; message: string }
  | { at: "query"; failAt?: number; action: "drop" | "hang" | "reset" }
  | { at: "query"; failAt?: number; action: "error"; code: string; message: string; fatal?: boolean };

function packet(type: string, body: Buffer) {
  const head = Buffer.alloc(5);
  head.write(type, 0, "latin1");
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}

function errorResponse(code: string, message: string, severity: string) {
  return packet("E", Buffer.from(`S${severity}\0V${severity}\0C${code}\0M${message}\0\0`, "utf8"));
}

const readyForQuery = () => packet("Z", Buffer.from("I"));
const startupDone = () => Buffer.concat([packet("R", Buffer.alloc(4)), packet("K", Buffer.alloc(8)), readyForQuery()]);
const commandDone = () => Buffer.concat([packet("C", Buffer.from("SELECT 0\0")), readyForQuery()]);

async function fakePostgres(behavior: Behavior) {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    let pending = Buffer.alloc(0);
    let started = false;
    let queries = 0;
    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      if (!started) {
        if (pending.length < 4 || pending.length < pending.readInt32BE(0)) return;
        pending = pending.subarray(pending.readInt32BE(0));
        started = true;
        if (behavior.at === "startup") {
          if (behavior.action === "drop") socket.destroy();
          if (behavior.action === "error") socket.end(errorResponse(behavior.code, behavior.message, "FATAL"));
          return;
        }
        socket.write(startupDone());
      }
      while (pending.length >= 5 && pending.length >= pending.readInt32BE(1) + 1) {
        const type = String.fromCharCode(pending[0]);
        pending = pending.subarray(pending.readInt32BE(1) + 1);
        // 単純な問い合わせ（Q）か、拡張プロトコルの区切り（S）ごとに 1 件と数える。
        if (type !== "Q" && type !== "S") continue;
        if (behavior.at !== "query" || queries++ !== (behavior.failAt ?? 0)) {
          socket.write(commandDone());
          continue;
        }
        if (behavior.action !== "error") {
          if (behavior.action === "drop") socket.destroy();
          // RST で切る（相手側では ECONNRESET になる）。
          if (behavior.action === "reset") socket.resetAndDestroy();
          return;
        }
        if (behavior.fatal) return void socket.end(errorResponse(behavior.code, behavior.message, "FATAL"));
        socket.write(Buffer.concat([errorResponse(behavior.code, behavior.message, "ERROR"), readyForQuery()]));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = () => new Promise<void>((resolve) => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolve());
  });
  return { port: (server.address() as net.AddressInfo).port, close };
}

async function thrownBy(behavior: Behavior | "unreachable", run: (prisma: PrismaClient) => Promise<unknown>, pool: { max?: number; connectionTimeoutMillis?: number } = {}) {
  const server = await fakePostgres(behavior === "unreachable" ? { at: "startup", action: "hang" } : behavior);
  if (behavior === "unreachable") await server.close();
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://u:p@127.0.0.1:${server.port}/db`, ...pool }) });
  try {
    await run(prisma);
  } catch (error) {
    return error;
  } finally {
    // 先に接続を切り、止まったままの問い合わせを終わらせてから接続プールを閉じる。
    await server.close();
    await prisma.$disconnect().catch(() => {});
  }
  throw new Error("the query was expected to fail");
}

const findUser = (prisma: PrismaClient) => prisma.user.findFirst({ where: { id: "user-1" } });
const lockRow = (db: Prisma.TransactionClient) => db.$queryRaw`SELECT 1 FOR UPDATE`;
const inTransaction = (run: (tx: Prisma.TransactionClient) => Promise<unknown>) => (prisma: PrismaClient) => prisma.$transaction(run);

describe("isTransientError with real Prisma 7 errors", () => {
  it("retries a connection that drops while connecting", async () => {
    const error = await thrownBy({ at: "startup", action: "drop" }, findUser);
    expect(error).toMatchObject({ message: "Connection terminated unexpectedly", clientVersion: expect.any(String) });
    expect(isTransientError(error)).toBe(true);
  });

  it("retries a connection that drops during a query inside a transaction", async () => {
    const error = await thrownBy({ at: "query", failAt: 1, action: "drop" }, inTransaction((tx) => tx.user.findFirst({ where: { id: "user-1" } })));
    expect(error).toMatchObject({ message: "Connection terminated unexpectedly", clientVersion: expect.any(String) });
    expect(isTransientError(error)).toBe(true);
  });

  it("retries a connect timeout and a full pool", async () => {
    const connect = await thrownBy({ at: "startup", action: "hang" }, findUser, { connectionTimeoutMillis: 150 });
    expect(connect).toMatchObject({ message: "Connection terminated due to connection timeout", clientVersion: expect.any(String) });
    expect(isTransientError(connect)).toBe(true);
    // 接続が 1 本だけのプールで、その 1 本が使われたままのとき、次の問い合わせは接続を待ちきれずに失敗する。
    const full = await thrownBy({ at: "query", action: "hang" }, (prisma) => {
      void findUser(prisma).catch(() => {});
      return findUser(prisma);
    }, { max: 1, connectionTimeoutMillis: 150 });
    expect(full).toMatchObject({ message: "timeout exceeded when trying to connect", clientVersion: expect.any(String) });
    expect(isTransientError(full)).toBe(true);
  });

  it("retries too many connections", async () => {
    const error = await thrownBy({ at: "startup", action: "error", code: "53300", message: "sorry, too many clients already" }, findUser);
    expect(error).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(error).toMatchObject({ code: "P2037" });
    expect(isTransientError(error)).toBe(true);
  });

  it.each([
    ["a deadlock on the row lock inside a transaction", { at: "query", failAt: 1, action: "error", code: "40P01", message: "deadlock detected" }, inTransaction(lockRow)],
    ["a serialization failure", { at: "query", action: "error", code: "40001", message: "could not serialize access due to concurrent update" }, lockRow],
    ["an administrator shutdown", { at: "query", action: "error", code: "57P01", message: "terminating connection due to administrator command", fatal: true }, lockRow],
    ["an unreachable server", "unreachable", lockRow],
  ] as const)("retries %s in a raw query (P2010)", async (_, behavior, run) => {
    const error = await thrownBy(behavior, run);
    expect(error).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(error).toMatchObject({ code: "P2010", meta: { driverAdapterError: expect.anything() } });
    expect(isTransientError(error)).toBe(true);
  });

  it("retries a deadlock and an unreachable server in model queries", async () => {
    const deadlock = await thrownBy({ at: "query", action: "error", code: "40P01", message: "deadlock detected" }, findUser);
    expect(deadlock).toMatchObject({ name: "DriverAdapterError", cause: { code: "40P01" } });
    expect(isTransientError(deadlock)).toBe(true);
    const unreachable = await thrownBy("unreachable", findUser);
    expect(unreachable).toMatchObject({ code: "P1001" });
    expect(isTransientError(unreachable)).toBe(true);
  });

  it("retries a reset connection in a raw query, a write conflict at commit and a broken batch transaction", async () => {
    const reset = await thrownBy({ at: "query", failAt: 1, action: "reset" }, inTransaction(lockRow));
    expect(reset).toMatchObject({ code: "P2010", meta: { driverAdapterError: { cause: { kind: "ConnectionClosed" } } } });
    expect(isTransientError(reset)).toBe(true);
    // COMMIT（BEGIN・行ロックの次の 3 件目）での直列化の失敗は、Prisma の型に包まれない DriverAdapterError のまま届く。
    const commit = await thrownBy({ at: "query", failAt: 2, action: "error", code: "40001", message: "could not serialize access" }, inTransaction(lockRow));
    expect(commit).toMatchObject({ name: "DriverAdapterError", cause: { kind: "TransactionWriteConflict" } });
    expect(isTransientError(commit)).toBe(true);
    const batch = await thrownBy({ at: "query", failAt: 1, action: "drop" }, (prisma) => prisma.$transaction([findUser(prisma), findUser(prisma)]));
    expect(batch).toMatchObject({ message: "Client has encountered a connection error and is not queryable", clientVersion: expect.any(String) });
    expect(isTransientError(batch)).toBe(true);
  });

  // 外側の例外が Prisma を通らないものでも、cause の Prisma の例外の文で一時的な失敗とみなさない（たどった先で緩めない）。
  it("does not loosen message matching while following the cause chain", async () => {
    const unique = await thrownBy({ at: "query", action: "error", code: "23505", message: "duplicate key value violates unique constraint \"User_pkey\"" }, findUser);
    Object.assign(unique as Error, { message: "fetch failed: Connection terminated unexpectedly" });
    expect(isTransientError(new Error("tool failed", { cause: unique }))).toBe(false);
    const quoted = Object.assign(new Error("value 'fetch failed' is invalid"), { clientVersion: "7.8.0" });
    expect(isTransientError(new Error("tool failed", { cause: quoted }))).toBe(false);
    expect(isTransientError(Object.assign(new Error("Connection terminated unexpectedly"), { clientVersion: "7.8.0", cause: new Error("fetch failed") }))).toBe(true);
    expect(isTransientError(Object.assign(new Error("query failed"), { clientVersion: "7.8.0", cause: new Error("fetch failed") }))).toBe(false);
  });

  // 失敗の文が利用者の値を引用していても、接続の失敗の言い回しだけでは一時的な失敗とみなさない。
  it("does not retry errors whose database message quotes user text", async () => {
    const unique = await thrownBy({ at: "query", action: "error", code: "23505", message: "duplicate key value violates unique constraint \"User_pkey\"" }, findUser);
    expect(unique).toMatchObject({ code: "P2002" });
    expect(isTransientError(unique)).toBe(false);
    const raw = await thrownBy({ at: "query", action: "error", code: "22P02", message: "invalid input syntax for type uuid: \"Connection terminated unexpectedly\"" }, lockRow);
    expect(raw).toMatchObject({ code: "P2010" });
    expect(isTransientError(raw)).toBe(false);
    const model = await thrownBy({ at: "query", action: "error", code: "22023", message: "invalid parameter value: \"fetch failed\"" }, findUser);
    expect(model).toMatchObject({ name: "DriverAdapterError", message: "invalid parameter value: \"fetch failed\"" });
    expect(isTransientError(model)).toBe(false);
  });

  it("judges initialization errors by their code and pg's own connection messages only", () => {
    expect(isTransientError(new Prisma.PrismaClientInitializationError("WASM query compiler was unexpectedly `undefined`", "7.8.0"))).toBe(false);
    expect(isTransientError(new Prisma.PrismaClientInitializationError("Can't reach database server at db:5432", "7.8.0", "P1001"))).toBe(true);
    expect(isTransientError(new Prisma.PrismaClientUnknownRequestError("Connection terminated unexpectedly", { clientVersion: "7.8.0" }))).toBe(true);
    expect(isTransientError(new Prisma.PrismaClientUnknownRequestError("value 'Connection terminated unexpectedly' is invalid", { clientVersion: "7.8.0" }))).toBe(false);
  });

  // Prisma は Unknown / Initialization の例外を投げ直すとき、文の頭に呼び出しの説明（と呼び出し位置・コードの抜粋）を付ける。
  // その頭だけを外し、残りの文（元の文）全体を pg の決まった文と比べる。
  it("compares the whole message after Prisma's invocation header with pg's connection messages", () => {
    const unknown = (message: string) => new Prisma.PrismaClientUnknownRequestError(message, { clientVersion: "7.8.0" });
    expect(isTransientError(unknown("\nInvalid `prisma.message.create()` invocation:\n\n\nConnection terminated unexpectedly"))).toBe(true);
    expect(isTransientError(unknown("\nInvalid `prisma.message.create()` invocation in\n/var/task/.next/server/chunks/1.js:1:2345\n\n  1 const a = 1\n→ 2 await prisma.message.create(\nConnection terminated unexpectedly"))).toBe(true);
    expect(isTransientError(unknown("\nInvalid `prisma.message.create()` invocation in\n/var/task/.next/server/chunks/1.js:1:2345\n\n  1 const a = 1\n→ 2 await prisma.message.create(\n\nConnection terminated unexpectedly"))).toBe(true);
    expect(isTransientError(new Prisma.PrismaClientInitializationError("\n\u001b[31mInvalid \u001b[1m`prisma.user.findFirst()`\u001b[22m invocation:\u001b[39m\n\n\ntimeout exceeded when trying to connect", "7.8.0"))).toBe(true);
    // 最後の行がほかの文なら、途中に接続の失敗の言い回しがあっても一時的な失敗とみなさない。頭の説明が無い複数行の文も同じ。
    expect(isTransientError(unknown("\nInvalid `prisma.message.create()` invocation:\n\n\nConnection terminated unexpectedly\nvalue is invalid"))).toBe(false);
    expect(isTransientError(unknown("value 'x\nConnection terminated unexpectedly"))).toBe(false);
    // 頭を外した残りが複数行（利用者の値を引用した文など）なら、最後の行が接続の失敗の言い回しでも一時的な失敗とみなさない。
    expect(isTransientError(unknown("\nInvalid `prisma.message.create()` invocation:\n\n\nvalue 'x\nConnection terminated unexpectedly"))).toBe(false);
    expect(isTransientError(unknown("\nInvalid `prisma.message.create()` invocation in\n/var/task/.next/server/chunks/1.js:1:2345\n\n  1 const a = 1\n→ 2 await prisma.message.create(\nvalue 'x\nConnection terminated"))).toBe(false);
    expect(isTransientError(new Prisma.PrismaClientInitializationError("\nInvalid `prisma.user.findFirst()` invocation:\n\n\nname 'My Diary\ntimeout expired", "7.8.0"))).toBe(false);
  });

  it("retries a transaction that could not start in time, but no other transaction API error", async () => {
    // 接続が 1 本だけのプールで、その 1 本が使われたまま（プール側に待つ上限は無い）：トランザクションは始められずに maxWait を過ぎる。
    const start = await thrownBy({ at: "query", action: "hang" }, (prisma) => {
      void findUser(prisma).catch(() => {});
      return prisma.$transaction((tx) => tx.user.findFirst({ where: { id: "user-1" } }), { maxWait: 200 });
    }, { max: 1 });
    expect(start).toMatchObject({ code: "P2028", message: expect.stringContaining("Unable to start a transaction in the given time.") });
    expect(isTransientError(start)).toBe(true);
    // 始めたあとのトランザクションの失敗（期限切れ・見つからない・閉じたあと）は、何かを実行したあとかもしれないので送り直さない。
    for (const message of [
      "Transaction API error: Transaction already closed: A commit cannot be executed on an expired transaction. The timeout for this transaction was 5000 ms, however 5100 ms passed since the start of the transaction. Consider increasing the interactive transaction timeout or doing less work in the transaction.",
      "Transaction API error: Transaction not found. Transaction ID is invalid, refers to an old closed transaction Prisma doesn't have information about anymore, or was obtained before disconnecting.",
      "Transaction API error: Transaction already closed: A query cannot be executed on a committed transaction.",
      // 文の全体が「始められなかった」の決まった文のときだけ送り直す（末尾が同じでも、ほかの文は送り直さない）。
      "Transaction API error: Transaction already closed: Unable to start a transaction in the given time.",
    ]) {
      expect(isTransientError(new Prisma.PrismaClientKnownRequestError(message, { code: "P2028", clientVersion: "7.8.0" }))).toBe(false);
    }
  });
});

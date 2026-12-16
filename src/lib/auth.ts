import { createHmac, randomUUID, timingSafeEqual } from "crypto";
import { cookies } from "next/headers";
import { isAppleLoginConfigured } from "@/lib/apple-identity-config";
import { getCookieSecret } from "@/lib/env";
import { isAccountLoginConfigured, isEmailLoginConfigured, isGoogleLoginConfigured } from "@/lib/google-auth";
import { normalizeEmail } from "@/lib/email-address";
import { isDeletedLogin } from "@/lib/deleted-accounts";
import { loginTimestamp } from "@/lib/login-time";
import { prisma } from "@/lib/prisma";
import { DEVICE_COOKIE } from "@/lib/cookie-names";

// 匿名利用者を識別するための Cookie 名。
const COOKIE_NAME = DEVICE_COOKIE;
// Cookie の有効期限。秒単位で 1 年。
const MAX_AGE = 60 * 60 * 24 * 365;

function getSecret() {
  // Cookie 署名用の秘密値を環境変数または開発用デフォルトから取得する。
  return getCookieSecret();
}

function sign(deviceId: string) {
  // deviceId だけを Cookie に入れると利用者側で自由に書き換えられる。
  // HMAC 署名を付け、サーバーが発行した ID かどうかを後で検証できるようにする。
  return createHmac("sha256", getSecret()).update(deviceId).digest("base64url");
}

function pack(deviceId: string) {
  // Cookie に保存する値を deviceId と署名の組にする。
  return `${deviceId}.${sign(deviceId)}`;
}

function unpack(value?: string) {
  // Cookie は「deviceId.signature」の形で保存している。
  // 署名長と値を timingSafeEqual で比較し、一致した場合だけ匿名デバイス ID として採用する。
  if (!value) return null;
  const [deviceId, signature] = value.split(".");

  if (!deviceId || !signature) return null;

  const expected = sign(deviceId);
  const expectedBuffer = Buffer.from(expected);
  const actualBuffer = Buffer.from(signature);

  if (
    expectedBuffer.length !== actualBuffer.length ||
    !timingSafeEqual(expectedBuffer, actualBuffer)
  ) {
    return null;
  }

  return deviceId;
}

async function issueDeviceId() {
  // 新しい匿名 ID を発行して httpOnly Cookie に保存する。クライアント JS から直接読まれないようにしている。
  const cookieStore = await cookies();
  const deviceId = randomUUID();

  cookieStore.set(COOKIE_NAME, pack(deviceId), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: MAX_AGE,
  });

  return deviceId;
}

export async function readAnonymousDeviceId() {
  const cookieStore = await cookies();
  return unpack(cookieStore.get(COOKIE_NAME)?.value);
}

export async function ensureAnonymousDeviceId() {
  // 既存 Cookie が有効ならその ID を使い、なければ新しい匿名 ID を発行する。
  const existingDeviceId = await readAnonymousDeviceId();

  return existingDeviceId ?? issueDeviceId();
}

type GoogleIdentity = {
  kind: "google";
  sub: string;
  email: string | null;
  // Google が確認済みとしたアドレス（小文字）。未確認なら null で、メールログインの利用者とはまとめない。
  verifiedEmail: string | null;
  name: string | null;
  image: string | null;
  // このログイン Cookie を発行した時刻（秒）。削除したアカウントの古い Cookie を見分ける。古い Cookie には無い。
  signedInAt: number | null;
};
type EmailIdentity = { kind: "email"; email: string; signedInAt: number | null };
type AppleIdentity = { kind: "apple"; sub: string; signedInAt: number | null };
export type AccountIdentity = GoogleIdentity | EmailIdentity | AppleIdentity;

export { normalizeEmail };

// ログイン Cookie（Auth.js の JWT）から、Google かメールのどちらでログインしているかを読む。
// 設定が無い環境や Auth.js の失敗では匿名利用に戻し、既存の API を止めない。
export async function getAccountIdentity(): Promise<AccountIdentity | null> {
  try { return await readAccountIdentity(); } catch { return null; }
}

// Account verification must distinguish an unavailable reader from a
// confirmed guest. Other routes retain anonymous fallback.
async function readAccountIdentity(request?: Request): Promise<AccountIdentity | null> {
  if (!isAccountLoginConfigured()) return null;
  const { auth, verifiedAccountSession } = await import("@/lib/google-auth");
  const session = request ? await verifiedAccountSession(request) : await auth();
  if (session?.appleSub && isAppleLoginConfigured()) {
    return { kind: "apple", sub: session.appleSub, signedInAt: session.signedInAt ?? null };
  }
  const sub = session?.user?.id;
  if (sub && isGoogleLoginConfigured()) {
    const email = session.user?.email ?? null;
    return {
      kind: "google",
      signedInAt: session.signedInAt ?? null,
      sub,
      email,
      verifiedEmail: email && session.googleEmailVerified ? normalizeEmail(email) : null,
      name: session.user?.name ?? null,
      image: session.user?.image ?? null,
    };
  }
  if (session?.loginEmail && isEmailLoginConfigured()) return { kind: "email", email: normalizeEmail(session.loginEmail), signedInAt: session.signedInAt ?? null };
  return null;
}

function isUniqueViolation(error: unknown) {
  return (error as { code?: string }).code === "P2002";
}

// いま使っている端末の匿名の行。まだどのアカウントにも紐付いていなければ、ログインした人がこのデータを引き継ぐ。
export async function currentDeviceUser(db: Pick<typeof prisma, "user"> = prisma) {
  const deviceId = await ensureAnonymousDeviceId();
  return db.user.upsert({ where: { deviceId }, update: {}, create: { deviceId } });
}

type UserRow = Awaited<ReturnType<typeof currentDeviceUser>>;
export type AccountProfile = { name: string | null; email: string | null; image: string | null; appleProfile?: true };
export type AccountSession =
  | { status: "signed_out" }
  | { status: "deleted" }
  | { status: "signed_in"; profile: AccountProfile; user: UserRow | null };

async function findOrCreateGoogleAccountUser(identity: GoogleIdentity): Promise<UserRow | null> {
  const profile = { email: identity.email, name: identity.name, image: identity.image };
  // 削除したアカウントの、削除より前のログイン Cookie は匿名で扱う。空のアカウントを作り直さず、
  // 削除のあとに作り直されたアカウントにも入れない（印の確認は行の検索と並行して行う）。
  const [existing, deleted] = await Promise.all([
    prisma.user.findUnique({ where: { googleSub: identity.sub } }),
    isDeletedLogin({ kind: "google", sub: identity.sub }, identity.signedInAt),
  ]);
  if (deleted) return null;

  if (existing) {
    // プロフィール（メール・名前・画像）が変わっていたときだけ更新する。確認済みのメールはまだ持っていなければ記録する
    // （このアドレスでメールログインしたときに同じ利用者になるように）。別の利用者が使っているアドレスなら付けない。
    const addEmail = identity.verifiedEmail && !existing.verifiedEmail ? identity.verifiedEmail : null;
    const changed =
      existing.email !== profile.email || existing.name !== profile.name || existing.image !== profile.image || addEmail;
    if (!changed) return existing;
    try {
      return await prisma.user.update({
        where: { id: existing.id },
        data: addEmail ? { ...profile, verifiedEmail: addEmail } : profile,
      });
    } catch (error) {
      if (!addEmail || !isUniqueViolation(error)) throw error;
      // このアドレスはすでに別の利用者のもの（確認済みの印が付く前の Google 利用者が、別の端末でメールログインした場合など）。
      // 2 人分のデータをまとめるには利用者 ID を含む保存先（ノートのファイルや表紙）まで移す必要があり危ないので、しない。
      // それぞれの利用者のまま残す（docs/architecture/database.md の verifiedEmail）。
      return prisma.user.update({ where: { id: existing.id }, data: profile });
    }
  }

  // このアドレスで先にメールログインしていた利用者がいれば、その利用者に Google を紐付ける（同じ人として扱う）。
  // アドレスが別の Google アカウントの利用者のものなら（Google 側でアドレスが移った場合など）、アドレスは付けずに進む。
  let claimEmail = identity.verifiedEmail;
  if (identity.verifiedEmail) {
    const byEmail = await prisma.user.findUnique({ where: { verifiedEmail: identity.verifiedEmail } });
    if (byEmail?.googleSub) claimEmail = null;
    if (byEmail && !byEmail.googleSub) {
      const linked = await prisma.user
        .updateMany({ where: { id: byEmail.id, googleSub: null }, data: { googleSub: identity.sub, ...profile } })
        .catch((error: unknown) => {
          if (isUniqueViolation(error)) return { count: 0 };
          throw error;
        });
      if (linked.count === 1) return prisma.user.findUniqueOrThrow({ where: { id: byEmail.id } });
      const raced = await prisma.user.findUnique({ where: { googleSub: identity.sub } });
      if (raced) return raced;
    }
  }

  // 初めての Google ログイン: いま使っている端末の匿名データをこのアカウントに引き継ぐ。
  const deviceUser = await currentDeviceUser();
  const data = {
    googleSub: identity.sub,
    ...profile,
    ...(claimEmail ? { verifiedEmail: claimEmail } : {}),
  };

  try {
    // 端末の利用者が別のアカウントに紐付済みなら引き継がず、新しい利用者を作る。
    // googleSub / verifiedEmail が null の行だけを条件に更新し、同時リクエストでも紐付けが 1 回だけになるようにする。
    const claimed = await prisma.user.updateMany({
      where: { id: deviceUser.id, googleSub: null, verifiedEmail: null, appleSub: null },
      data,
    });

    if (claimed.count === 1) {
      return await prisma.user.findUniqueOrThrow({ where: { id: deviceUser.id } });
    }

    const raced = await prisma.user.findUnique({ where: { googleSub: identity.sub } });
    if (raced) return raced;

    return await prisma.user.create({ data: { deviceId: randomUUID(), ...data } });
  } catch (error) {
    // 別の端末が同じアカウントを同時に初回ログインして一意制約に当たった場合は、先に作られた行を使う。
    // 同じアドレスのメールログインの行が先にできていたら、その行に紐付け直す。
    if (!isUniqueViolation(error)) throw error;

    const winner = await prisma.user.findUnique({ where: { googleSub: identity.sub } });
    if (winner) return winner;
    const byEmail = identity.verifiedEmail
      ? await prisma.user.findUnique({ where: { verifiedEmail: identity.verifiedEmail } })
      : null;
    if (byEmail && !byEmail.googleSub) return findOrCreateGoogleAccountUser(identity);
    // 同時に別の Google アカウントがこのアドレスを取った: アドレスを付けずにやり直す（毎回失敗し続けないように）。
    if (byEmail && claimEmail) return findOrCreateGoogleAccountUser({ ...identity, verifiedEmail: null });
    throw error;
  }
}

async function findOrCreateEmailAccountUser(identity: EmailIdentity): Promise<UserRow | null> {
  // 同じアドレスの利用者（メールで、または確認済みの Google で以前ログインした人）がいればその人。
  // 削除したアカウントの、削除より前のログイン Cookie は匿名で扱う（findOrCreateGoogleAccountUser と同じ）。
  const [existing, deleted] = await Promise.all([
    prisma.user.findUnique({ where: { verifiedEmail: identity.email } }),
    isDeletedLogin({ kind: "email", email: identity.email }, identity.signedInAt),
  ]);
  if (deleted) return null;
  if (existing) return existing;

  // 初めてのログイン: いま使っている端末の匿名データを引き継ぐ。端末の行がすでに誰かのものなら新しい利用者を作る。
  const deviceUser = await currentDeviceUser();
  try {
    const claimed = await prisma.user.updateMany({
      where: { id: deviceUser.id, googleSub: null, verifiedEmail: null, appleSub: null },
      data: { verifiedEmail: identity.email, email: identity.email },
    });
    if (claimed.count === 1) return await prisma.user.findUniqueOrThrow({ where: { id: deviceUser.id } });

    const raced = await prisma.user.findUnique({ where: { verifiedEmail: identity.email } });
    if (raced) return raced;

    return await prisma.user.create({
      data: { deviceId: randomUUID(), verifiedEmail: identity.email, email: identity.email },
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const winner = await prisma.user.findUnique({ where: { verifiedEmail: identity.email } });
    if (winner) return winner;
    throw error;
  }
}

// アカウント（Google またはメール）に紐付いた行か。未ログインの端末にこの行のデータを見せてはいけない。
export function isAccountUser(user: { googleSub: string | null; verifiedEmail?: string | null; appleSub?: string | null }) {
  return Boolean(user.googleSub || user.verifiedEmail || user.appleSub);
}

// 削除の確認中に別のタブでログイン先が変わっても、その人のプロフィール更新・匿名データの引き継ぎをしない。
// 先に対象の行を確定してから削除印を確認する。途中で同じログイン ID が再登録されても、古い Cookie で新しい行を選ばない。
export async function findAccountForDeletion() {
  const identity = await getAccountIdentity();
  if (!identity) return null;
  const where = identity.kind === "email" ? { verifiedEmail: identity.email }
    : identity.kind === "google" ? { googleSub: identity.sub } : { appleSub: identity.sub };
  const user = await prisma.user.findUnique({
    where,
    select: { id: true, googleSub: true, verifiedEmail: true, appleSub: true, appleRevokedAt: true },
  });
  if (!user || (await isDeletedLogin(identity, identity.signedInAt))) return null;
  if (identity.kind === "apple" && appleSessionRevoked(identity, user.appleRevokedAt)) return null;
  return user;
}

export async function getOrCreateUser() {
  // ログイン済みならそのアカウントの利用者を返す。
  const identity = await getAccountIdentity();
  if (identity?.kind === "google") return (await findOrCreateGoogleAccountUser(identity)) ?? anonymousUser();
  if (identity?.kind === "email") return (await findOrCreateEmailAccountUser(identity)) ?? anonymousUser();
  if (identity?.kind === "apple") return (await findAppleSessionUser(identity)) ?? anonymousUser();

  return anonymousUser();
}

function appleSessionRevoked(identity: AppleIdentity, revokedAt: Date | null) {
  return Boolean(revokedAt && (!identity.signedInAt || identity.signedInAt <= loginTimestamp(revokedAt.getTime())));
}

async function findAppleSessionUser(identity: AppleIdentity) {
  // 削除済み印と利用者行を並列に読む。削除済み・失効済みの記録は常に優先して否決する。
  const [user, deleted] = await Promise.all([
    prisma.user.findUnique({ where: { appleSub: identity.sub } }),
    isDeletedLogin({ kind: "apple", sub: identity.sub }, identity.signedInAt),
  ]);
  if (deleted) return null;
  if (user && appleSessionRevoked(identity, user.appleRevokedAt)) return null;
  return user;
}

async function findOrCreateAnonymousRow(deviceId: string) {
  // 既存端末の大半は SELECT 1 回で済ませ、行が無いときだけ同時作成競合に安全な create を行う。
  const existing = await prisma.user.findUnique({ where: { deviceId } });
  if (existing) return existing;
  try {
    return await prisma.user.create({ data: { deviceId } });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const winner = await prisma.user.findUnique({ where: { deviceId } });
    if (winner) return winner;
    throw error;
  }
}

// 未ログインなら従来どおり Cookie の deviceId と DB の User を対応させる。
async function anonymousUser() {
  const existingDeviceId = await readAnonymousDeviceId();
  if (!existingDeviceId) {
    return prisma.user.create({ data: { deviceId: await issueDeviceId() } });
  }
  const user = await findOrCreateAnonymousRow(existingDeviceId);

  if (!isAccountUser(user)) return user;

  // この端末の Cookie はアカウントの行を指している。ログアウト後やログインを無効にした環境で、
  // 認証なしにそのアカウントのデータを見せないよう、新しい匿名の利用者に切り替える。
  return prisma.user.create({ data: { deviceId: await issueDeviceId() } });
}

// 1 回の JWT 解析と 1 回の DB 解決で、ログイン中のプロフィールと User 行をまとめて返す（GET /api/account 用）。
// Apple は読んだ User 行をプロフィールと状態判定の両方に使い回し、削除・失効・不在時は signed_out を返す。
// Google / メールは削除済み Cookie なら匿名行を作らず deleted を返し、DB 障害時だけ JWT のプロフィールで表示を続ける。
export async function resolveAccountSession(request: Request): Promise<AccountSession> {
  const identity = await readAccountIdentity(request);
  if (!identity) return { status: "signed_out" };

  if (identity.kind === "apple") {
    const user = await findAppleSessionUser(identity);
    if (!user || !isAccountUser(user)) return { status: "signed_out" };
    return {
      status: "signed_in",
      profile: { name: user.name, email: user.email, image: null, appleProfile: true },
      user,
    };
  }

  const profile: AccountProfile =
    identity.kind === "email"
      ? { name: null, email: identity.email, image: null }
      : { name: identity.name, email: identity.email, image: identity.image };

  try {
    const user =
      identity.kind === "google"
        ? await findOrCreateGoogleAccountUser(identity)
        : await findOrCreateEmailAccountUser(identity);
    if (!user || !isAccountUser(user)) return { status: "deleted" };
    return { status: "signed_in", profile, user };
  } catch {
    return { status: "signed_in", profile, user: null };
  }
}

// 画面に出すアカウントのプロフィール（Google の名前・写真、メールログインならアドレスだけ）。未ログインなら null。
export async function currentAccountProfile(): Promise<AccountProfile | null> {
  const identity = await getAccountIdentity();
  if (!identity) return null;
  if (identity.kind === "email") return { name: null, email: identity.email, image: null };
  if (identity.kind === "apple") {
    const user = await findAppleSessionUser(identity);
    return user && { name: user.name, email: user.email, image: null, appleProfile: true };
  }
  return { name: identity.name, email: identity.email, image: identity.image };
}

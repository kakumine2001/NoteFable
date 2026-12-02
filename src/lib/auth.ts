import { createHmac, randomUUID, timingSafeEqual } from "crypto";
import { cookies } from "next/headers";
import { isAppleLoginConfigured } from "@/lib/apple-identity-config";
import { getCookieSecret } from "@/lib/env";
import { isAccountLoginConfigured, isEmailLoginConfigured, isGoogleLoginConfigured } from "@/lib/google-auth";
import { normalizeEmail } from "@/lib/email-address";
import { isDeletedLogin } from "@/lib/deleted-accounts";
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
  if (!isAccountLoginConfigured()) return null;

  try {
    const { auth } = await import("@/lib/google-auth");
    const session = await auth();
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
  } catch {
    return null;
  }
}

function isUniqueViolation(error: unknown) {
  return (error as { code?: string }).code === "P2002";
}

// いま使っている端末の匿名の行。まだどのアカウントにも紐付いていなければ、ログインした人がこのデータを引き継ぐ。
export async function currentDeviceUser(db: Pick<typeof prisma, "user"> = prisma) {
  const deviceId = await ensureAnonymousDeviceId();
  return db.user.upsert({ where: { deviceId }, update: {}, create: { deviceId } });
}

async function getOrCreateGoogleUser(identity: GoogleIdentity): Promise<Awaited<ReturnType<typeof currentDeviceUser>>> {
  const profile = { email: identity.email, name: identity.name, image: identity.image };
  // 削除したアカウントの、削除より前のログイン Cookie は匿名で扱う。空のアカウントを作り直さず、
  // 削除のあとに作り直されたアカウントにも入れない（印の確認は行の検索と並行して行う）。
  const [existing, deleted] = await Promise.all([
    prisma.user.findUnique({ where: { googleSub: identity.sub } }),
    isDeletedLogin({ kind: "google", sub: identity.sub }, identity.signedInAt),
  ]);
  if (deleted) return anonymousUser();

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
    if (byEmail && !byEmail.googleSub) return getOrCreateGoogleUser(identity);
    // 同時に別の Google アカウントがこのアドレスを取った: アドレスを付けずにやり直す（毎回失敗し続けないように）。
    if (byEmail && claimEmail) return getOrCreateGoogleUser({ ...identity, verifiedEmail: null });
    throw error;
  }
}

async function getOrCreateEmailUser(identity: EmailIdentity) {
  // 同じアドレスの利用者（メールで、または確認済みの Google で以前ログインした人）がいればその人。
  // 削除したアカウントの、削除より前のログイン Cookie は匿名で扱う（getOrCreateGoogleUser と同じ）。
  const [existing, deleted] = await Promise.all([
    prisma.user.findUnique({ where: { verifiedEmail: identity.email } }),
    isDeletedLogin({ kind: "email", email: identity.email }, identity.signedInAt),
  ]);
  if (deleted) return anonymousUser();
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

export async function getOrCreateUser() {
  // ログイン済みならそのアカウントの利用者を返す。
  const identity = await getAccountIdentity();
  if (identity?.kind === "google") return getOrCreateGoogleUser(identity);
  if (identity?.kind === "email") return getOrCreateEmailUser(identity);
  if (identity?.kind === "apple") return (await findAppleSessionUser(identity)) ?? anonymousUser();

  return anonymousUser();
}

async function findAppleSessionUser(identity: AppleIdentity) {
  if (await isDeletedLogin({ kind: "apple", sub: identity.sub }, identity.signedInAt)) return null;
  const user = await prisma.user.findUnique({ where: { appleSub: identity.sub } });
  if (user?.appleRevokedAt && (!identity.signedInAt || identity.signedInAt * 1000 <= user.appleRevokedAt.getTime())) return null;
  return user;
}

// 未ログインなら従来どおり Cookie の deviceId と DB の User を対応させる。
async function anonymousUser() {
  const deviceId = await ensureAnonymousDeviceId();
  const user = await prisma.user.upsert({
    where: { deviceId },
    update: {},
    create: { deviceId },
  });

  if (!isAccountUser(user)) return user;

  // この端末の Cookie はアカウントの行を指している。ログアウト後やログインを無効にした環境で、
  // 認証なしにそのアカウントのデータを見せないよう、新しい匿名の利用者に切り替える。
  return prisma.user.create({ data: { deviceId: await issueDeviceId() } });
}

// 画面に出すアカウントのプロフィール（Google の名前・写真、メールログインならアドレスだけ）。未ログインなら null。
export async function currentAccountProfile(): Promise<{ name: string | null; email: string | null; image: string | null; appleProfile?: true } | null> {
  const identity = await getAccountIdentity();
  if (!identity) return null;
  if (identity.kind === "email") return { name: null, email: identity.email, image: null };
  if (identity.kind === "apple") {
    const user = await findAppleSessionUser(identity);
    return user && { name: user.name, email: user.email, image: null, appleProfile: true };
  }
  return { name: identity.name, email: identity.email, image: identity.image };
}

// ログイン時刻（秒）。削除後の同じ秒の再ログインを区別できるようミリ秒を残す。
// Cookie に signedInAt として入れ、Auth.js が Cookie を更新しても変えない。
// 削除したアカウントの古い Cookie を見分けるのに使う（deleted-accounts.ts）。
export function loginTimestamp(now = Date.now()) {
  return now / 1000;
}

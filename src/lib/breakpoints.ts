// 画面幅の境目。Tailwind の sm（40rem）・lg（64rem）と同じ値で、CSS の @media も同じ rem で書く。
// メディアクエリの rem はブラウザーの標準の文字サイズが基準なので、文字を大きくしている人には同じ画面でも一段狭い配置になる
// （文字 125% の 1024px 幅は 51.2rem で、サイドバーは引き出しになりメニューのボタンが出る）。px で書くと Tailwind の sm: / lg: と
// 境目がずれ、サイドバーもメニューのボタンも出ない幅ができてしまう。
export const PHONE_MEDIA_QUERY = "(width < 40rem)";
export const TABLET_UP_MEDIA_QUERY = "(min-width: 40rem)";
export const DRAWER_MEDIA_QUERY = "(width < 64rem)";
export const DESKTOP_MEDIA_QUERY = "(min-width: 64rem)";

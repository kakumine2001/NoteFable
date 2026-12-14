// スライドのエディターをスマホの並べ方にする幅（slides-editor.tsx）。上部バーもこの幅では題名をその場で直せるようにする
// （エディターのツールバーに題名を出さないため。app/page.tsx）。軽いモジュールに置き、上部バーがエディター本体を読み込まないようにする。
export const SLIDES_PHONE_QUERY = "(max-width: 640px)";

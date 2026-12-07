// モデルに渡す私的なデータ（添付ファイルの文字など）を、=== で始まる決まった区切り行で囲む。
// 本文の行が区切り行（=== ...）に見えると終わりと誤読されうるので、区切りに見える行頭だけ崩す
// （chat-project-context.ts のプロジェクトのページ・ファイルと同じ崩し方）。
export const defangDelimiters = (text: string) => text.replace(/^([ \t]*)={3,}/gm, "$1= = =");

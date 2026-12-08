// チャットに添付された画像の参照（1 行まるごと「![説明](attachment:ID)」の行）。
// サーバー側の変換（note-attachments.ts）と、純粋なスライド本文の読み込み（slides/ai-edit.ts）の両方で同じ規則を使う。
// 前後の空白は各リーダーの trim() とそろえ、改行（\r・\n）以外の空白文字を受け入れる。
export const ATTACHMENT_IMAGE_LINE = /^([^\S\r\n]*)!\[([^\]\n]*)\]\(attachment:([A-Za-z0-9_-]{1,64})\)([^\S\r\n]*)$/;

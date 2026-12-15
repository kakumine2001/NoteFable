import { createHash } from "node:crypto";

// cuid と同じ形。既存の AI 生成の再送にも使うため、ハッシュの接頭辞と桁の順序は変えない。
export function requestPageId(userId: string, purpose: string, clientRequestId: string) {
  const digest = createHash("sha256").update(`notefable:ai-request-page:v1\n${purpose}\n${userId}\n${clientRequestId}`).digest("hex");
  let value = BigInt(`0x${digest}`);
  let id = "";
  for (let index = 0; index < 24; index++) {
    id += (value % BigInt(36)).toString(36);
    value /= BigInt(36);
  }
  return `c${id}`;
}

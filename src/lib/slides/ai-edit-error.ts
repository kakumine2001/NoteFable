// 既存のスライド操作と、要素単位の操作で共通の入力エラー（呼び出し側で操作番号を付ける）。
export class SlidesEditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SlidesEditError";
  }
}

export function requireFields(value: unknown, fields: readonly string[], label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new SlidesEditError(`${label} must be an object.`);
  for (const key of Object.keys(value)) {
    if (!fields.includes(key)) throw new SlidesEditError(`Unknown ${label} field "${key}".`);
  }
}

import type { Message } from "@/types/chat";

// サーバーに保存済みの発言の ID（cuid）か。表示中だけの発言は crypto.randomUUID() の仮の ID で、報告・編集・再生成はできない。
export function isSavedMessageId(id: string) {
  return /^c[a-z0-9]{20,}$/.test(id);
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// 値どうしが構造まで厳密に等しいか。
// プリミティブは Object.is、プレーン配列は長さと要素順、プレーンオブジェクトは自身の列挙可能キー集合と値で比較し、
// それ以外（Date・Map・クラス実体・関数など）は参照一致のときだけ等しいとみなす。
export function isStructurallyEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;

  const aIsArray = Array.isArray(a);
  const bIsArray = Array.isArray(b);
  if (aIsArray || bIsArray) {
    if (!aIsArray || !bIsArray || a.length !== b.length) return false;
    if (Object.getPrototypeOf(a) !== Array.prototype || Object.getPrototypeOf(b) !== Array.prototype) return false;
    for (let index = 0; index < a.length; index++) {
      const aHas = Object.prototype.hasOwnProperty.call(a, index);
      const bHas = Object.prototype.hasOwnProperty.call(b, index);
      if (aHas !== bHas) return false;
      if (aHas && !isStructurallyEqual(a[index], b[index])) return false;
    }
    return true;
  }

  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  if (Object.getOwnPropertySymbols(a).length > 0 || Object.getOwnPropertySymbols(b).length > 0) return false;

  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let index = 0; index < keysA.length; index++) {
    const key = keysA[index];
    if (!Object.prototype.propertyIsEnumerable.call(b, key)) return false;
    if (!isStructurallyEqual(a[key], b[key])) return false;
  }
  return true;
}

function keepTurnDisplay(saved: Message, previous: Message): Message {
  const renderKey = previous.renderKey ?? previous.id;
  // A failed or stopped image turn has no saved attachment to suppress the chat model label.
  if (previous.isImageTurn && !previous.generatedImages?.length && previous.content === saved.content) {
    return { ...saved, renderKey, isImageTurn: true };
  }
  return { ...saved, renderKey };
}

/**
 * サーバーから再取得した履歴へ差し替える際、すでに画面に出ている発言の React key（renderKey）を引き継ぐ。
 * - ID が一致する保存済み発言は、それまでの renderKey をそのまま維持する。
 * - handoffIds に明示された「今まさに保存された楽観表示のターン」（送信・再生成・編集の完了分）だけは、
 *   サーバーから返った末尾の新しい保存済み発言へ role 一致で renderKey を引き継ぎ、
 *   アンマウント→再マウントによる入場アニメーションの再再生や状態の消失を防ぐ。
 * - 失敗時のロールバック（拒否された編集の復元など）や版切り替え（‹ 1/2 ›）では handoffIds を渡さないため、
 *   別メッセージへ誤ってキーを引き継がない。
 */
export function reconcileFetchedMessages(
  previous: Message[],
  fetched: Message[],
  handoffIds?: readonly string[],
): Message[] {
  if (previous.length === 0 || fetched.length === 0) return fetched;

  const prevById = new Map<string, Message>();
  for (const message of previous) {
    prevById.set(message.id, message);
  }

  // 既に割り当て済みのキーを二重に使わないように記録する。
  const usedKeys = new Set<string>();
  const result: Message[] = fetched.map((message) => {
    const existing = prevById.get(message.id);
    if (!existing) return message;
    const renderKey = existing.renderKey;
    usedKeys.add(renderKey ?? message.id);
    const next = renderKey ? keepTurnDisplay(message, existing) : message;
    // 内容が変わっていない発言は手元のオブジェクト参照を維持し、memo 済みの ChatMessage の無駄な再描画を防ぐ。
    return isStructurallyEqual(existing, next) ? existing : next;
  });

  if (handoffIds?.length) {
    const candidates = handoffIds
      .map((id) => prevById.get(id))
      .filter((message): message is Message =>
        message !== undefined && !isSavedMessageId(message.id) && !message.failed,
      );

    if (candidates.length > 0 && result.length >= candidates.length) {
      const start = result.length - candidates.length;
      const canHandoff = candidates.every((candidate, offset) => {
        const target = result[start + offset];
        return !prevById.has(target.id) && target.role === candidate.role;
      });
      if (canHandoff) {
        for (let offset = 0; offset < candidates.length; offset++) {
          const candidate = candidates[offset];
          const inheritedKey = candidate.renderKey ?? candidate.id;
          if (!usedKeys.has(inheritedKey)) {
            usedKeys.add(inheritedKey);
            result[start + offset] = keepTurnDisplay(result[start + offset], candidate);
          }
        }
      }
    }
  }

  return result;
}

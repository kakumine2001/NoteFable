import { useEffect, useRef, useState } from "react";
import { createSessionOutcomeStore, type CharacterTurnOutcome } from "@/lib/characters";

export function useCharacterOutcomes() {
  const [characterOutcomes, setCharacterOutcomes] = useState<Record<string, CharacterTurnOutcome>>({});
  const outcomeStoreRef = useRef<ReturnType<typeof createSessionOutcomeStore> | null>(null);
  function flashCharacterOutcome(sessionKey: string, kind: CharacterTurnOutcome | null) {
    if (!outcomeStoreRef.current) {
      outcomeStoreRef.current = createSessionOutcomeStore({ onChange: setCharacterOutcomes });
    }
    outcomeStoreRef.current.flash(sessionKey, kind);
  }
  useEffect(() => () => outcomeStoreRef.current?.dispose(), []);

  function migrateCharacterOutcome(fromKey: string, toSessionId: string) {
    outcomeStoreRef.current?.migrate(fromKey, toSessionId);
  }

  return { characterOutcomes, flashCharacterOutcome, migrateCharacterOutcome };
}

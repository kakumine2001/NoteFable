"use client";

import { Settings } from "lucide-react";
import { useState, type ReactNode } from "react";
import { AccountButton } from "@/components/account-button";
import { useT } from "@/components/i18n-provider";
import { useAccount } from "@/lib/account-store";
import { LazySettingsDialog, SETTINGS_INTENT_HANDLERS } from "@/lib/lazy-dialogs";

// サイドバー下部のフローティングバー（Claude / ChatGPT 調）：
// 左にアカウント（またはログイン＋設定歯車）、右に高コントラストの「＋ 新しいチャット / 新規作成」ピル。
export function SidebarFooter({ primaryAction }: { primaryAction?: ReactNode }) {
  const t = useT();
  const { account } = useAccount();
  // 未ログイン時・アカウント読込中／読込失敗時も歯車を出し、言語・外観・ヘルプへ必ず届くようにする。
  const signedIn = Boolean(account?.user);
  const [settingsOpen, setSettingsOpen] = useState(false);

  if (signedIn && settingsOpen) setSettingsOpen(false);

  return (
    <div className="sidebar-footer">
      <div className="sidebar-footer-left">
        <div className="sidebar-footer-account"><AccountButton /></div>
        {!signedIn && <>
          <button type="button" className="sidebar-settings-trigger" aria-haspopup="dialog" aria-expanded={settingsOpen}
            aria-label={t("Settings")} title={t("Settings")} {...SETTINGS_INTENT_HANDLERS} onClick={() => setSettingsOpen(true)}>
            <Settings size={17} aria-hidden="true" />
          </button>
          {settingsOpen && <LazySettingsDialog user={null} onClose={() => setSettingsOpen(false)} onLazyDismiss={() => setSettingsOpen(false)} />}
        </>}
      </div>
      {primaryAction}
    </div>
  );
}

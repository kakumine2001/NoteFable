import AVFoundation
import Combine
import SwiftUI

// 悬浮 Liquid Glass 输入栏。上限提示在玻璃卡外；卡内依次是错误、引用、笔记、附件、生成图片标记、输入框、控件（＋、模型胶囊、麦克风、发送键）和状态。
// 卡片圆角 30、内边距 10；输入框与底行控件保持与网页 412×915 一致的布局与尺寸。

@MainActor
struct ChatComposer: View {
    let voice: VoiceRecorder
    /// 卡片下方的留白，由 ChatWorkspace 按键盘和安全区决定。
    let bottomPadding: CGFloat
    /// 每加一就聚焦输入框一次（引用回答、点了最近的笔记、项目快捷新聊天）。
    let focusRequest: Int
    var placeholderOverride: String? = nil
    var onSendOverride: (() -> Void)? = nil
    let onFocusChange: (Bool) -> Void
    let onModelClick: () -> Void
    /// 「＋」菜单里要弹出选择器或窗口的项在动作前调用（收起键盘）。
    let onWillPresent: () -> Void
    let onPickSource: (ChatAttachmentPickerSource) -> Void
    let onAttachPages: () -> Void
    @Binding var recentPhotosOpen: Bool
    let recentPhotosLoader: RecentPhotosLoader

    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    @Environment(NFOverlayCenter.self) private var overlays: NFOverlayCenter?
    @Environment(\.scenePhase) private var scenePhase
    @State private var selection = ChatComposerSelection()
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.nfChromePath) private var chromePath
    @State private var focused = false
    @State private var columnMaxWidth: CGFloat = 760

    var body: some View {
        let state = app.chat.state
        // 发送前重传快过期的附件时发出的内容已定：文字、引用、笔记不能再改（附件随时可以点掉，会取消这次发送）。
        let uploading = state.upload != nil
        let trayAnimation = NFMotion.unlessReduced(NFMotion.spring(0.32), reduceMotion)
        VStack(alignment: .leading, spacing: 0) {
            limitPrompt(state)
            if recentPhotosOpen, !uploading {
                ChatRecentPhotosTray(
                    loader: recentPhotosLoader,
                    onSelectAsset: { asset in
                        withAnimation(trayAnimation) { recentPhotosOpen = false }
                        app.chat.importFiles { await ChatAttachmentFiles.loadAsset(asset) }
                    },
                    onOpenPhotoLibrary: {
                        withAnimation(trayAnimation) { recentPhotosOpen = false }
                        onWillPresent()
                        onPickSource(.photos)
                    },
                    onDismiss: {
                        withAnimation(trayAnimation) { recentPhotosOpen = false }
                    }
                )
                .padding(.bottom, 8)
                .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
            }
            composerCard(state, uploading: uploading)
        }
        .animation(trayAnimation, value: recentPhotosOpen)
        .frame(maxWidth: columnMaxWidth)
        .padding(.horizontal, 10.4)
        .padding(.top, 8)
        .padding(.bottom, bottomPadding)
        .frame(maxWidth: .infinity)
        .onGeometryChange(for: CGFloat.self) { proxy in
            // 网页表单的 .notion-page-column：47.5rem，宽到 1440 时改用 clamp(50rem, 48vw, 55rem)。
            let width = proxy.size.width
            return width >= 1440 ? min(880, max(800, width * 0.48)) : 760
        } action: { maxWidth in
            columnMaxWidth = maxWidth
        }
        .onDisappear { voice.cancel() }
        .onChange(of: overlays?.ids.isEmpty) { _, empty in
            if empty == false { voice.cancel() }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { voice.cancel() }
        }
        .onChange(of: state.notice) { _, next in
            if next != nil, voice.state.notice != nil { voice.cancel() }
        }
        .onChange(of: state.filesError) { _, next in
            if next != nil, voice.state.notice != nil { voice.cancel() }
        }
        .onChange(of: state.sending || uploading) { _, busy in
            if busy { voice.cancel() }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)
            .receive(on: RunLoop.main)) { notification in
            if voice.state.phase == .recording,
               let type = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
               type == AVAudioSession.InterruptionType.began.rawValue {
                voice.cancel()
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.routeChangeNotification)
            .receive(on: RunLoop.main)) { notification in
            voice.audioRouteChanged(notification)
        }
        .onChange(of: uploading) { _, nowUploading in
            if nowUploading && recentPhotosOpen {
                recentPhotosOpen = false
            }
        }
    }

    private func composerCard(_ state: ChatUiState, uploading: Bool) -> some View {
        let error = state.sessionVerification == .retry ? L("signin_error_offline")
            : voice.state.notice?.localized(using: app.systemText)
                ?? composerErrorText(filesError: state.filesError, notice: state.notice, systemText: app.systemText)
        let shape = RoundedRectangle(cornerRadius: 30, style: .continuous)
        let focusAnimation = NFMotion.unlessReduced(NFMotion.cssEase(0.12), reduceMotion)
        return NFGlassContainer(spacing: NFChromeMetrics.containerSpacing) {
            VStack(alignment: .leading, spacing: 0) {
                if let error { ComposerError(text: error) }
                // 网页：引用在最上面，笔记在附件上面。
                if let quote = state.quote {
                    ChatComposerQuote(quote: quote, enabled: !uploading) { app.chat.clearQuote() }
                }
                if !state.attachedPages.isEmpty {
                    PendingPages(pages: state.attachedPages, enabled: !uploading) { id in app.chat.removeAttachedPage(id) }
                }
                if !state.files.isEmpty {
                    PendingFiles(
                        files: state.files,
                        uploads: state.uploads,
                        onRemove: { uri in app.chat.removeFile(uri) },
                        onRetry: { uri in app.chat.retryUpload(uri) }
                    )
                }
                inputControls(state, uploading: uploading)
                ComposerStatus(upload: state.upload)
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .clipShape(shape)
            .nfGlassBackground(.regular, in: shape, solidFill: Sm.surface, stroke: Sm.borderStrong)
            .nfChromeShadow(Sm.composerShadow, radius: 14, y: 8)
            .nfChromeShadow(Color(argb: 0x0A0C1730), radius: 1, y: 1)
            .overlay {
                if chromePath == .solid {
                    shape.strokeBorder(focused ? Sm.accentLine : .clear, lineWidth: 1)
                        .animation(focusAnimation, value: focused)
                        .allowsHitTesting(false)
                }
            }
        }
    }

    /// 存储空间不够（网页 StorageLimitPrompt）优先：总要说明原因；未登录时给登录入口。
    /// 未登录撞到当日上限：网页只在服务端开了登录、且还没登录时显示（GuestLimitPrompt 里的判断）。
    /// 免费用户撞到用量上限时，跳到设置里的 App Store 方案。
    @ViewBuilder
    private func limitPrompt(_ state: ChatUiState) -> some View {
        let account = app.account.state
        if let storage = state.storageLimit {
            GuestLimitPrompt(storage: storage, attachmentsLost: !state.files.isEmpty)
        } else if let kind = state.guestLimit, account.configured, account.user == nil {
            GuestLimitPrompt(kind: kind, attachmentsLost: !state.files.isEmpty || !state.attachedPages.isEmpty)
        } else if let kind = state.upgradeLimit, account.appStoreBilling, account.user != nil {
            GuestLimitPrompt(usage: UsageLimitInfo(tier: "member", kind: kind), attachmentsLost: false) {
                app.chat.dismissUpgradeLimit()
            }
        }
    }

    private func inputControls(_ state: ChatUiState, uploading: Bool) -> some View {
        let draft = app.chat.draft
        // 历史还没读到、附件不合格、附件还在上传（或失败）或拷贝时不能发送。
        let canSend = !state.verifyingIdentity && !state.messagesLoading && !state.messagesFailed && !state.versionSwitching && state.filesError == nil
            && state.upload == nil && state.importing == 0 && !state.uploadsPending
        // 已经按了停止、在等回答结束时不能再点。
        let sendEnabled = state.sending ? !state.stopping : state.sessionVerification == .retry || (canSend && !ApiText.isBlank(draft))
        let placeholder = state.imageMode ? L("image_hint") : (placeholderOverride ?? L("message_hint"))
        return VStack(alignment: .leading, spacing: 4) {
            if state.imageMode {
                ImageModeChip { app.chat.setImageMode(false) }
            }
            ChatComposerInput(
                text: draft,
                preview: ScreenshotHooks.scene == .chatVoice ? mergeTranscribedText(draft, "What time should we leave for Kyoto?") : voice.preview,
                selection: selection,
                placeholder: placeholder,
                readOnly: uploading || voice.state.phase != .idle || ScreenshotHooks.scene == .chatVoice,
                focusRequest: focusRequest,
                onTextChange: { text in
                    if voice.state.notice != nil { voice.cancel() }
                    app.chat.updateDraft(text)
                },
                onFocusChange: { value in
                    focused = value
                    if value && recentPhotosOpen {
                        recentPhotosOpen = false
                    }
                    onFocusChange(value)
                },
                // 粘贴的图片或文件先拷进缓存再走附件的校验；拷贝期间不能发送（ChatViewModel.importFiles）。
                onPasteFiles: { files in
                    app.chat.importFiles { await ChatAttachmentFiles.savePasted(files) }
                }
            )
            if ScreenshotHooks.scene == .chatVoice {
                ChatVoiceBar(state: ChatVoiceBar.preview, cancel: {}, confirm: {})
            } else if voice.state.phase != .idle {
                ChatVoiceBar(state: voice.state, cancel: { voice.cancel() }, confirm: { voice.confirm() })
            } else {
                toolbar(state, uploading: uploading, canSend: canSend, sendEnabled: sendEnabled)
            }
        }
    }

    private func toolbar(_ state: ChatUiState, uploading: Bool, canSend: Bool, sendEnabled: Bool) -> some View {
        HStack(spacing: 0) {
            ChatAttachButton(
                enabled: !uploading && !state.verifyingIdentity,
                recentPhotosOpen: $recentPhotosOpen,
                onWillPresent: onWillPresent,
                onPickSource: onPickSource,
                onAttachPages: onAttachPages,
                onToggleRecentPhotos: {
                    let next = !recentPhotosOpen
                    if next { onWillPresent() }
                    recentPhotosOpen = next
                }
            )
            if let model = state.selectedModel {
                ChatModelPill(
                    label: model.selectionLabel,
                    effort: state.selectedReasoning.map { ChatReasoningText.label($0) },
                    action: onModelClick
                )
                .padding(.leading, 6)
            }
            Spacer(minLength: 6)
            if !state.sending {
                ChatVoiceButton(icon: Lucide.mic, label: L("voice_input"), enabled: canSend && !voice.requestingPermission) {
                    recentPhotosOpen = false
                    voice.request(app: app, router: router, selection: selection)
                }
                .padding(.trailing, 6)
            }
            ChatSendButton(sending: state.sending, enabled: sendEnabled, retry: state.sessionVerification == .retry) {
                Haptics.light()
                voice.cancel()
                if state.sending {
                    app.chat.stop()
                } else if state.sessionVerification == .retry {
                    app.refreshSessionOnForeground()
                } else if let onSendOverride {
                    app.aiConsent.require {
                        onSendOverride()
                    }
                } else {
                    app.aiConsent.require {
                        app.chat.send(app.chat.draft)
                    }
                }
            }
        }
    }
}

/// 模型按钮（.codex-model-trigger，手机）：高 40、全圆角胶囊、左右 13.6、间距 6.4；玻璃卡上用柔和半透明底。
private struct ChatModelPill: View {
    let label: String
    let effort: String?
    let action: () -> Void

    @Environment(\.nfChromePath) private var chromePath

    var body: some View {
        let ink = chromePath == .native ? chromePath.primaryInk : Sm.text
        let subInk = chromePath == .native ? chromePath.secondaryInk : Sm.muted
        let bg: Color = {
            switch chromePath {
            case .native: return Color.primary.opacity(0.065)
            case .material: return Sm.hover
            case .solid: return Sm.modelPill
            }
        }()
        Button(action: action) {
            HStack(spacing: 6.4) {
                Text(label)
                    .font(.nf(15, weight: 500))
                    .foregroundStyle(ink)
                    .lineLimit(1)
                    .truncationMode(.tail)
                if let effort {
                    Text(effort)
                        .font(.nf(15, weight: 500))
                        .foregroundStyle(subInk)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                LucideIcon(Lucide.chevronDown, size: 16, color: subInk)
            }
            .padding(.horizontal, 13.6)
            .frame(height: 40)
        }
        .buttonStyle(.pressable(
            background: bg,
            pressedBackground: chromePath == .solid ? Sm.modelPillPressed : Sm.active,
            cornerRadius: 20,
            scale: 0.97
        ))
    }
}

/// 发送键（.notion-send，手机）：40 的圆；可发送时墨色底白箭头，不可发送时柔和灰底。生成中换成停止键。
private struct ChatSendButton: View {
    let sending: Bool
    let enabled: Bool
    let retry: Bool
    let action: () -> Void

    @Environment(\.nfChromePath) private var chromePath

    var body: some View {
        let foreground = enabled ? Sm.onInk : Sm.faint
        let disabledFill = chromePath == .native ? Color.primary.opacity(0.07) : Sm.hover
        Button(action: action) {
            Group {
                if sending {
                    RoundedRectangle(cornerRadius: 1.3)
                        .fill(foreground)
                        .frame(width: 12, height: 12)
                } else {
                    LucideIcon(Lucide.arrowUp, size: 24, strokeWidth: 2.1, color: foreground)
                }
            }
            .frame(width: 40, height: 40)
        }
        .buttonStyle(.pressable(
            background: enabled ? Sm.ink : disabledFill, pressedBackground: Sm.inkHover, cornerRadius: 20, scale: 0.97
        ))
        .disabled(!enabled)
        .accessibilityLabel(L(sending ? "stop" : retry ? "retry" : "send"))
    }
}

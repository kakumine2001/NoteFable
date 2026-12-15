import SwiftUI

// 回答一回合（网页 chat-message.tsx 的助手部分，Android `AssistantTurn.kt`），从上到下：
// 标签 → 过程面板（等待中或有步骤时）→ 生成的图片 / 生成中占位 → 正文 → 提案卡片 → 失败文 → 操作行。
// 数值来自网页 412x915 的实测（docs/architecture/android-native.md 的对照表）。
//
// 这里的 body 不读 `app.chat.state`：生成途中 state 每来一段字都变，读了它所有回答都要跟着重算。
// 要用聊天状态的小部件（标签行的模型名和角色状态、版本切换、"…"菜单）各自去读。

struct AssistantTurn: View {
    private let message: UiMessage
    private let sessionId: String?
    private let isLatest: Bool
    @State private var firstDeliveredImageId: String?
    @State private var postcardStart: Date?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @Environment(AppEnvironment.self) private var app

    init(message: UiMessage, sessionId: String?, isLatest: Bool) {
        self.message = message
        self.sessionId = sessionId
        self.isLatest = isLatest
        _postcardStart = State(initialValue: message.drawingImage ? Date() : nil)
    }

    var body: some View {
        let systemText = app.systemText
        // 网页 shouldShowThinking：还在等、没有正文也没有图片。
        let thinking = message.streaming && !message.generatingImage && message.content.isEmpty && message.images.isEmpty
        let progress = message.activity.progressSteps()
        let proposals = mergeProposals(message.proposals, message.activity)
        let markdown = message.answerMarkdown
        let answerParts = message.displayedAnswerParts(systemText, markdown: markdown)
        // 代码围栏可能没有结束，避免把报错一起复制。
        let errorDetail = markdown == message.content ? message.errorDetail : (message.failure ?? message.activityFailure)?.detail
        let hideHeader = message.hideAssistantHeader(body: answerParts.body)
        VStack(alignment: .leading, spacing: 0) {
            if !hideHeader {
                AssistantLabelRow(modelId: message.modelId, imageAnswer: message.isImageAnswer,
                                  isLatest: isLatest && !message.drawingImage)
                    .transition(reduceMotion ? .identity : .opacity.combined(with: .move(edge: .top)))
            }
            if thinking || !progress.isEmpty {
                // 等待中是已等的秒数，完成后是正文出现前用的秒数（最少 1 秒）。
                ChatActivity(steps: progress, thinking: thinking, startedAt: message.startedAt, thinkingMs: message.thinkingMs)
                    .animation(reduceMotion ? nil : .easeOut(duration: 0.26), value: message.drawingImage)
                    .transition(.opacity)
            }
            if !message.images.isEmpty {
                // Use the first ID on the delivery frame too, before onChange records it.
                GeneratedImageGrid(
                    images: message.images,
                    postcardStart: postcardStart,
                    freshDeliveryID: postcardStart != nil ? (firstDeliveredImageId ?? message.images.first?.id) : nil
                )
            }
            if message.drawingImage {
                GeneratingImagePreview(startedAt: postcardStart ?? Date())
                    .transition(.identity)
                    .padding(.bottom, 13.6)
            }
            if !answerParts.body.isEmpty {
                // 写完的回答可以选中文字（生成途中是普通 Text，最省）；本文完整的回答选中后菜单里多一个「问 NoteFable」。
                AnswerMarkdown(answerParts.body)
                    .environment(\.answerSelectable, !message.streaming)
                    .environment(\.answerQuote, quoteAction(body: answerParts.body))
            }
            if !proposals.isEmpty {
                ProposalCards(proposals: proposals)
            }
            if let detail = errorDetail {
                Text(L("request_failed", detail == CONNECTION_FAILED ? L("check_connection") : systemText.localize(detail)))
                    .font(.nf(15))
                    .foregroundStyle(Sm.danger)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, 6)
            }
            actionRow(markdown: markdown, citations: answerParts.citations)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.26), value: hideHeader)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(hideHeader ? L("ai_reply") : "")
        .onChange(of: message.drawingImage, initial: true) { _, drawing in
            if drawing && postcardStart == nil { postcardStart = Date() }
        }
        .onChange(of: message.images.first?.id, initial: true) { _, id in
            if postcardStart != nil && firstDeliveredImageId == nil { firstDeliveredImageId = id }
        }
        .onDisappear {
            if !message.drawingImage {
                postcardStart = nil
                firstDeliveredImageId = nil
            }
        }
    }

    private func quoteAction(body: String) -> AnswerQuoteAction? {
        let quotable = !message.streaming && message.errorDetail == nil && !message.usageLimit &&
            !message.generatingImage && !ChatText.isBlank(body)
        guard quotable else { return nil }
        let chat = app.chat
        return AnswerQuoteAction(
            title: L("ask_notefable"),
            isAvailable: { chat.state.upload == nil },
            perform: { text in chat.setQuote(text) }
        )
    }

    /// 只有报错的历史回答仍可重新生成和举报。
    @ViewBuilder
    private func actionRow(markdown: String, citations: [WebCitation]) -> some View {
        let failed = message.errorDetail != nil || message.usageLimit
        let storedFailure = markdown != message.content && !message.id.hasPrefix(ChatViewModel.LOCAL_ID_PREFIX)
        let hasAnswer = !ChatText.isBlank(markdown)
        if !message.streaming && !message.usageLimit && !message.generatingImage && (hasAnswer || storedFailure) {
            AnswerActions(message: message, markdown: hasAnswer ? markdown : nil, sessionId: sessionId, citations: citations)
        } else if message.streaming && !failed && !message.generatingImage && !ChatText.isBlank(message.content) {
            // 生成中先预留与操作行相同的高度（上距 6.4 + 按钮 36），避免完成瞬间正文往上跳（网页 answer-actions-placeholder）。
            Color.clear.frame(height: 42.4).accessibilityHidden(true)
        } else if !message.streaming && !message.generatingImage {
            let report = !failed && !message.images.isEmpty && !message.id.hasPrefix(ChatViewModel.LOCAL_ID_PREFIX)
            if message.versions != nil || report {
                HStack(spacing: 2) {
                    if let versions = message.versions { AnswerVersionNav(versions: versions) }
                    if report { AnswerReportOnlyAction(messageId: message.id) }
                }
                .padding(.top, 6.4)
                .padding(.leading, -10.4)
            }
        }
    }
}

/// 回答顶部：选中的角色（40）+ 模型名（网页 .notion-role-label.is-assistant：间距 8、下距 8.8；
/// 模型名 .notion-role-model：正文字体 13、500、灰色）。不再重复 NOTEFABLE 文字，读屏念"AI 回答 · 模型名"。
/// 图片不是聊天模型画的：图片回答（生成中、成功或失败）不显示模型名。最新一条回答的角色跟着生成状态动。
private struct AssistantLabelRow: View {
    let modelId: String?
    let imageAnswer: Bool
    let isLatest: Bool

    @Environment(AppEnvironment.self) private var app

    var body: some View {
        let state = app.chat.state
        let modelLabel: String? = imageAnswer ? nil : modelId.flatMap { id in state.models.first { $0.id == id }?.label }
        let character: CharacterState = isLatest ? state.activeReplyCharacterState() : .idle
        let aiReply = L("ai_reply")
        HStack(spacing: 8) {
            AppIconView(
                icon: app.appIcon.icon,
                state: character,
                size: 40,
                stage: .chat,
                animated: character != .idle && character != .hidden
            )
            if let modelLabel {
                Text(modelLabel)
                    .font(.nf(13, weight: 500))
                    .nfLineHeight(18, fontSize: 13)
                    .foregroundStyle(Sm.muted)
            }
        }
        .padding(.bottom, 8.8)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(modelLabel.map { "\(aiReply) · \($0)" } ?? aiReply)
    }
}

import SwiftUI

/// 空白聊天页的「最近编辑」。卡片主体打开页面，底部的独立按钮切换下一条消息的附加页面。
struct ChatRecentNotes: View {
    let pages: [NotePageSummary]
    let selected: [ChatProjectNote]
    /// 上传附件时不能改。
    let enabled: Bool
    let onToggle: (ChatProjectNote) -> Void
    let onOpen: (String) -> Void
    let onViewAll: () -> Void

    var body: some View {
        let recent = recentChatNotes(pages)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 0) {
                Text(L("recently_edited"))
                    .font(.nf(13, weight: 600))
                    .foregroundStyle(Sm.muted)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                Button(action: onViewAll) {
                    HStack(spacing: 4) {
                        Text(L("all_notes"))
                            .font(.nf(13))
                            .foregroundStyle(Sm.muted)
                            .fixedSize(horizontal: false, vertical: true)
                        LucideIcon(Lucide.chevronRight, size: 14, color: Sm.muted)
                    }
                    .padding(.horizontal, 4)
                    .frame(minHeight: 48)
                }
                .buttonStyle(.pressable(cornerRadius: 4.8))
            }
            ScrollView(.horizontal) {
                HStack(alignment: .top, spacing: 8) {
                    ForEach(recent) { page in
                        ChatRecentNoteCard(
                            page: page,
                            attached: selected.contains { $0.id == page.id },
                            canToggle: canToggleRecentNote(page.id, selected: selected, enabled: enabled),
                            onToggle: { onToggle(ChatProjectNote(page: page)) },
                            onOpen: { onOpen(page.id) }
                        )
                    }
                }
                .padding(.horizontal, 3.2)
                .padding(.vertical, 4)
            }
            .scrollIndicators(.hidden)
        }
        .padding(.top, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct ChatRecentNoteCard: View {
    let page: NotePageSummary
    let attached: Bool
    let canToggle: Bool
    let onToggle: () -> Void
    let onOpen: () -> Void

    var body: some View {
        let title = displayPageTitle(page.title, kind: page.kind)
        let action = L(attached ? "note_attached" : "attach_pages_submit")
        let actionColor = attached ? Sm.blue : Sm.text
        let shape = RoundedRectangle(cornerRadius: 14.4)
        let iconShape = RoundedRectangle(cornerRadius: 8)
        VStack(spacing: 0) {
            Button(action: onOpen) {
                VStack(alignment: .leading, spacing: 0) {
                    NoteCoverBanner(cover: page.cover, coverPosition: page.coverPosition, kind: page.kind)
                        .frame(height: 32)
                        .overlay(alignment: .bottom) { NFDivider() }
                    Text(title)
                        .font(.nf(14, weight: 600))
                        .nfLineHeight(20, fontSize: 14)
                        .foregroundStyle(isUntitledPageTitle(page.title) ? Sm.muted : Sm.text)
                        .lineLimit(2, reservesSpace: true)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(minHeight: 42, alignment: .topLeading)
                        .padding(.horizontal, 12)
                        .padding(.top, 20)
                        .padding(.bottom, 8)
                }
                .overlay(alignment: .topLeading) {
                    NoteIconGlyph(page.icon, emojiSize: 16, iconSize: 17, color: pageKindColor(page.kind), kind: page.kind)
                        .frame(width: 32, height: 32)
                        .background(Sm.surface, in: iconShape)
                        .overlay { iconShape.strokeBorder(Sm.border, lineWidth: 1) }
                        .shadow(color: Color(argb: 0x120F172A), radius: 2, x: 0, y: 1)
                        .padding(.leading, 12)
                        .padding(.top, 16)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .buttonStyle(.pressable(cornerRadius: 0))
            .accessibilityLabel(L("open_note_title", title))

            NFDivider()
            Button(action: onToggle) {
                HStack(spacing: 6) {
                    LucideIcon(attached ? Lucide.check : Lucide.paperclip, size: 14, color: actionColor)
                    Text(action)
                        .font(.nf(13, weight: 500))
                        .foregroundStyle(actionColor)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.horizontal, 8)
                .frame(maxWidth: .infinity, minHeight: 44)
            }
            .buttonStyle(.pressable(background: attached ? Sm.accentSoft : .clear, cornerRadius: 0, disabledOpacity: 0.55))
            .disabled(!canToggle)
            .accessibilityLabel("\(action) \(title)")
            .accessibilityAddTraits(attached ? .isSelected : [])
        }
        .frame(width: 152)
        .clipShape(shape)
        .background {
            shape.fill(Sm.surface)
                .shadow(color: Color.black.opacity(0.12), radius: 1, x: 0, y: 1)
        }
        .overlay { shape.strokeBorder(attached ? Sm.accentLine : Sm.border, lineWidth: 1).allowsHitTesting(false) }
    }
}

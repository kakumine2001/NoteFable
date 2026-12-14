import SwiftUI

/// 三页示意均在本机绘制，不创建聊天、页面或提案。
struct OnboardingSheet: View {
    @Environment(AppEnvironment.self) private var app
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.layoutDirection) private var layoutDirection
    @Environment(\.nfChromePath) private var chrome

    private var step: Int { app.onboarding.currentStep }
    private var lastStep: Bool { step == OnboardingPolicy.stepCount - 1 }
    private var motion: Animation? { NFMotion.unlessReduced(NFMotion.iosSmooth, reduceMotion) }

    var body: some View {
        sheet
            .presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.height(570), .large])
            .presentationDragIndicator(.visible)
            .presentationCornerRadius(28)
            .onChange(of: step) { _, _ in Haptics.selection() }
    }

    // 采用自定高度，让普通字号下的插图和正文能一起放下。iOS 26 保留系统原生玻璃。
    @ViewBuilder
    private var sheet: some View {
        if #available(iOS 26.0, *) {
            content.background {
                (chrome == .solid ? Sm.surface : Color.clear).ignoresSafeArea()
            }
        } else {
            content.presentationBackground(chrome == .solid ? AnyShapeStyle(Sm.surface) : AnyShapeStyle(.regularMaterial))
        }
    }

    private var content: some View {
        VStack(spacing: 0) {
            header
                .fixedSize(horizontal: false, vertical: true)
            TabView(selection: Binding(
                get: { step },
                set: { app.onboarding.selectStep($0) }
            )) {
                page(0, title: L("onboarding_step1_title"), body: L("onboarding_step1_body")) {
                    chatPreview
                }
                .tag(0)
                .onAppear { ScreenshotHooks.markReady(.onboarding) }

                page(1, title: L("onboarding_step2_title"), body: L("onboarding_step2_body")) {
                    workspacePreview
                }
                .tag(1)

                page(2, title: L("onboarding_step3_title"), body: L("onboarding_step3_body")) {
                    proposalPreview
                }
                .tag(2)
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            footer
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: 460)
        .frame(maxWidth: .infinity)
        .padding(.top, 14)
        .padding(.bottom, 16)
    }

    private var header: some View {
        HStack(spacing: 12) {
            Text(L("onboarding_step_label", step + 1, OnboardingPolicy.stepCount))
                .font(.subheadline.weight(.medium))
                .monospacedDigit()
                .foregroundStyle(Sm.muted)
            Spacer(minLength: 0)
            if !lastStep {
                Button { app.onboarding.dismiss() } label: {
                    Text(L("onboarding_skip"))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Sm.text)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("onboarding.skip")
            }
        }
        .frame(minHeight: 44)
        .padding(.horizontal, 24)
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }

    private func page<Preview: View>(
        _ index: Int, title: String, body: String, @ViewBuilder preview: () -> Preview
    ) -> some View {
        let illustration = preview()
        return GeometryReader { bounds in
            ScrollView(.vertical) {
                VStack(spacing: 0) {
                    illustration
                        .padding(16)
                        .frame(maxWidth: .infinity, minHeight: 200)
                        .background(Sm.sidebar, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
                        .accessibilityHidden(true)
                    Text(title)
                        .font(.title2.bold())
                        .tracking(layoutDirection == .rightToLeft ? 0 : -0.4)
                        .foregroundStyle(Sm.ink)
                        .accessibilityAddTraits(.isHeader)
                        .accessibilityIdentifier("onboarding.title.\(index)")
                        .padding(.top, 24)
                    Text(body)
                        .font(.body)
                        .lineSpacing(3)
                        .foregroundStyle(Sm.text)
                        .padding(.top, 10)
                }
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 22)
                .padding(.vertical, 12)
                .frame(minHeight: bounds.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
    }

    private var footer: some View {
        VStack(spacing: 18) {
            HStack(spacing: 6) {
                ForEach(0..<OnboardingPolicy.stepCount, id: \.self) { index in
                    Capsule()
                        .fill(index == step ? Sm.ink : Sm.borderStrong)
                        .frame(width: index == step ? 20 : 7, height: 7)
                }
            }
            .animation(motion, value: step)
            .accessibilityHidden(true)

            HStack(spacing: 12) {
                if step > 0 {
                    Button {
                        withAnimation(motion) { app.onboarding.goBack() }
                    } label: {
                        Text(L("back"))
                            .font(.body.weight(.medium))
                            .foregroundStyle(Sm.text)
                            .padding(.horizontal, 16)
                            .frame(minWidth: 50, minHeight: 50)
                            .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("onboarding.back")
                }
                Button {
                    withAnimation(motion) { app.onboarding.advance() }
                } label: {
                    Text(lastStep ? L("onboarding_done") : L("onboarding_continue"))
                        .font(.headline)
                        .foregroundStyle(Sm.onInk)
                        .padding(.horizontal, 20)
                        .padding(.vertical, 10)
                        .frame(maxWidth: .infinity, minHeight: 52)
                        .background(Sm.ink, in: Capsule())
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("onboarding.next")
            }
            .multilineTextAlignment(.center)
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        }
        .padding(.horizontal, 22)
        .padding(.top, 12)
    }

    // MARK: - 本地插图

    private var chatPreview: some View {
        VStack(spacing: 18) {
            Mascot(icon: app.appIcon.icon, lookDown: false, state: .idle, size: 72)
            HStack(spacing: 12) {
                capability(Lucide.globe, color: Sm.blue)
                capability(Lucide.image, color: Sm.kindWhiteboard)
                capability(Lucide.paperclip, color: Sm.kindSlidesText)
            }
        }
    }

    private func capability(_ icon: [String], color: Color) -> some View {
        LucideIcon(icon, size: 21, color: color)
            .frame(width: 48, height: 40)
            .background(Sm.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .shadow(color: Sm.composerShadow, radius: 5, y: 2)
    }

    private var workspacePreview: some View {
        VStack(spacing: 14) {
            ViewThatFits(in: .horizontal) {
                workspaceCards(stacked: false)
                workspaceCards(stacked: true)
            }
            HStack(spacing: 6) {
                LucideIcon(Lucide.check, size: 14, strokeWidth: 2.5)
                Text(L("answer_save_to_page"))
            }
            .font(.nf(13, weight: 600))
            .foregroundStyle(Sm.blue)
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(Sm.accentSoft, in: Capsule())
        }
    }

    // 窄窗口、长译名时改为三行，避免把单词从中间断开。
    private func workspaceCards(stacked: Bool) -> some View {
        let layout = stacked ? AnyLayout(VStackLayout(spacing: 6)) : AnyLayout(HStackLayout(spacing: 6))
        return layout {
            workspaceCard(.note, label: L("notes"), color: Sm.kindNote, stacked: stacked)
            workspaceCard(.whiteboard, label: L("ws_section_whiteboards"), color: Sm.kindSlidesText, stacked: stacked)
            workspaceCard(.slides, label: L("page_kind_slides"), color: Sm.kindWhiteboard, stacked: stacked)
        }
    }

    private func workspaceCard(_ kind: PageKind, label: String, color: Color, stacked: Bool) -> some View {
        let layout = stacked ? AnyLayout(HStackLayout(spacing: 9)) : AnyLayout(VStackLayout(spacing: 9))
        let tile: CGFloat = stacked ? 26 : 38
        return layout {
            LucideIcon(pageKindIcon(kind), size: stacked ? 16 : 22, color: color)
                .frame(width: tile, height: tile)
                .background(color.opacity(0.12), in: Circle())
            Text(label)
                .font(.nf(12, weight: 600))
                .foregroundStyle(Sm.ink)
                .fixedSize(horizontal: !stacked, vertical: true)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, stacked ? 5 : 12)
        .frame(maxWidth: stacked ? 220 : .infinity, alignment: stacked ? .leading : .center)
        .background(Sm.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .shadow(color: Sm.composerShadow, radius: 5, y: 2)
    }

    private var proposalPreview: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                LucideIcon(Lucide.filePenLine, size: 20, color: Sm.blue)
                Capsule().fill(Sm.ink.opacity(0.24)).frame(maxWidth: 108, minHeight: 7, maxHeight: 7)
            }
            VStack(alignment: .leading, spacing: 6) {
                Capsule().fill(Sm.borderStrong).frame(height: 5)
                Capsule().fill(Sm.borderStrong).frame(maxWidth: 150, minHeight: 5, maxHeight: 5)
            }
            HStack(spacing: 8) {
                LucideIcon(Lucide.plus, size: 14, strokeWidth: 2.5, color: .green)
                Capsule().fill(Color.green.opacity(0.48)).frame(height: 5)
            }
            .padding(8)
            .background(Color.green.opacity(0.12), in: RoundedRectangle(cornerRadius: 8))
            HStack(spacing: 8) {
                Text(L("proposal_apply"))
                    .foregroundStyle(Sm.onInk)
                    .padding(.horizontal, 14).padding(.vertical, 6)
                    .background(Sm.ink, in: Capsule())
                Text(L("proposal_undo"))
                    .foregroundStyle(Sm.text)
                    .padding(.horizontal, 14).padding(.vertical, 6)
                    .background(Sm.hover, in: Capsule())
            }
            .font(.nf(13, weight: 600))
        }
        .padding(16)
        .frame(maxWidth: 270)
        .background(Sm.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .shadow(color: Sm.composerShadow, radius: 8, y: 4)
    }
}

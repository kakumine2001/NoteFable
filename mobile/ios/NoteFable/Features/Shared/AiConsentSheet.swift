import SwiftUI

/// App Store Review Guideline 5.1.2(i): explicit disclosure and opt-in consent sheet shown before
/// sending any user content to third-party AI providers (OpenAI, Anthropic, Google, DeepSeek).
struct AiConsentSheet: View {
    @Environment(AppEnvironment.self) private var app
    @Environment(\.openURL) private var openURL
    @Environment(\.layoutDirection) private var layoutDirection

    var body: some View {
        ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: 14) {
                ZStack {
                    Circle()
                        .fill(Sm.accentSoft)
                        .frame(width: 44, height: 44)
                    LucideIcon(Lucide.sparkles, size: 22, color: Sm.blue)
                }
                .accessibilityHidden(true)

                Text(L("ios_ai_consent_title"))
                    .font(.nf(20, weight: 650))
                    .nfLineHeight(26, fontSize: 20)
                    .foregroundStyle(Sm.ink)
                    .fixedSize(horizontal: false, vertical: true)

                Text(L("ios_ai_consent_body"))
                    .font(.nf(14))
                    .nfLineHeight(21, fontSize: 14)
                    .foregroundStyle(Sm.text)
                    .fixedSize(horizontal: false, vertical: true)

                Text(L("ios_ai_consent_revoke_hint"))
                    .font(.nf(13))
                    .nfLineHeight(19.5, fontSize: 13)
                    .foregroundStyle(Sm.muted)
                    .fixedSize(horizontal: false, vertical: true)

                Button {
                    if let url = URL(string: app.siteUrl + "/privacy") {
                        openURL(url)
                    }
                } label: {
                    HStack(spacing: 4) {
                        Text(L("privacy"))
                            .font(.nf(14, weight: 500))
                        LucideIcon(Lucide.externalLink, size: 14, color: Sm.blue)
                            .accessibilityHidden(true)
                    }
                    .foregroundStyle(Sm.blue)
                }
                .buttonStyle(.plain)
                .padding(.top, 2)

                VStack(spacing: 10) {
                    Button {
                        app.aiConsent.allow()
                    } label: {
                        Text(L("ios_ai_consent_allow"))
                            .font(.nf(16, weight: 600))
                            .foregroundStyle(Sm.onInk)
                            .frame(maxWidth: .infinity)
                            .frame(minHeight: 50)
                    }
                    .buttonStyle(.pressable(background: Sm.ink, pressedBackground: Sm.inkHover, cornerRadius: 25, scale: 0.97))
                    .accessibilityIdentifier("aiConsent.allow")

                    Button {
                        app.aiConsent.decline()
                    } label: {
                        Text(L("ios_ai_consent_decline"))
                            .font(.nf(15, weight: 500))
                            .foregroundStyle(Sm.text)
                            .frame(maxWidth: .infinity)
                            .frame(minHeight: 44)
                    }
                    .buttonStyle(.pressable(background: Sm.hover, pressedBackground: Sm.border, cornerRadius: 22, scale: 0.98))
                    .accessibilityIdentifier("aiConsent.decline")
                }
                .padding(.top, 8)
            }
            .padding(.horizontal, 20)
            .padding(.top, 24)
            .padding(.bottom, 20)
        }
        .background(Sm.surface.ignoresSafeArea())
        .environment(\.layoutDirection, layoutDirection)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}

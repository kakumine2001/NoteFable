import SwiftUI

// 侧栏最下面账号的那一块（网页 SidebarFooter 的左半边，Android AccountUi.kt 的 SignInButton / ProfileRow）。

/// 侧栏底部的账号：服务端开了登录才显示。未登录是"登录"按钮（点了打开登录窗口），登录后是账号行（或 Claude 风格圆形头像按钮，点了打开设置）。
struct AccountRow: View {
    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    private let glassStyle: Bool
    private let compactAvatar: Bool

    init(glassStyle: Bool = false, compactAvatar: Bool = false) {
        self.glassStyle = glassStyle
        self.compactAvatar = compactAvatar
    }

    var body: some View {
        let account = app.account.state
        Group {
            if account.configured {
                if let user = account.user {
                    if compactAvatar {
                        AccountAvatarButton(user: user, glassStyle: glassStyle) { router.openSettings() }
                    } else {
                        AccountProfileRow(user: user, glassStyle: glassStyle) { router.openSettings() }
                    }
                } else {
                    // 网页 SignInButton：只放"登录"，点了打开登录窗口（SignInDialog）。
                    SignInButton(subtle: true, glassStyle: glassStyle) { router.openSignIn() }
                }
            }
        }
        .frame(maxWidth: compactAvatar && account.user != nil ? nil : .infinity, alignment: .leading)
    }
}

/// 登录后侧栏底部的圆形玻璃头像按钮（Claude 风格）：仅显示头像，点按打开设置，把横向空间留给旁边的「+ 新聊天」胶囊。
private struct AccountAvatarButton: View {
    let user: AccountUser
    let glassStyle: Bool
    let action: () -> Void
    @Environment(\.nfChromePath) private var chromePath

    var body: some View {
        let name = user.rowName ?? L("account")
        Button(action: action) {
            UserAvatar(user: user, size: 34)
                .frame(width: 44, height: 44)
                .modifier(AccountCircleGlassModifier(enabled: glassStyle))
        }
        .buttonStyle(.pressable(
            pressedBackground: glassStyle ? nil : Sm.hover,
            cornerRadius: 22,
            scale: (glassStyle && chromePath != .native) ? 0.96 : 1
        ))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(name + " · " + L("acct_settings"))
        .accessibilityAddTraits(.isButton)
    }
}

private struct AccountCircleGlassModifier: ViewModifier {
    let enabled: Bool

    func body(content: Content) -> some View {
        if enabled {
            content.nfGlassBackground(.interactive, in: Circle(), solidFill: Sm.surface, stroke: Sm.border)
        } else {
            content
        }
    }
}

/// "登录"按钮（网页 SignInButton / .signin-open-button 的手机尺寸）。
struct SignInButton: View {
    private let cornerRadius: CGFloat
    private let subtle: Bool
    private let glassStyle: Bool
    private let action: () -> Void
    @Environment(\.nfChromePath) private var chromePath

    init(cornerRadius: CGFloat? = nil, subtle: Bool = false, glassStyle: Bool = false, action: @escaping () -> Void) {
        self.subtle = subtle
        self.glassStyle = glassStyle
        self.cornerRadius = cornerRadius ?? (subtle ? 9 : 6)
        self.action = action
    }

    var body: some View {
        if glassStyle {
            let ink = chromePath == .native ? chromePath.primaryInk : Sm.ink
            let iconInk = chromePath == .native ? chromePath.secondaryInk : Sm.muted
            Button(action: action) {
                HStack(spacing: 7) {
                    LucideIcon(Lucide.circleUser, size: 16, color: iconInk)
                    Text(L("sign_in"))
                        .font(.nf(15, weight: 560))
                        .foregroundStyle(ink)
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                }
                .padding(.horizontal, 14)
                .frame(maxWidth: .infinity)
                .frame(height: NFChromeMetrics.control)
                .nfGlassBackground(.interactive, in: Capsule(), solidFill: Sm.surface, stroke: Sm.border)
            }
            .buttonStyle(.pressable(
                pressedBackground: nil,
                cornerRadius: NFChromeMetrics.control / 2,
                scale: chromePath == .native ? 1 : 0.97
            ))
        } else if subtle {
            let shape = RoundedRectangle(cornerRadius: cornerRadius)
            Button(action: action) {
                HStack(spacing: 7) {
                    LucideIcon(Lucide.circleUser, size: 16, color: Sm.muted)
                    Text(L("sign_in"))
                        .font(.nf(15, weight: 600))
                        .foregroundStyle(Sm.ink)
                        .lineLimit(1)
                }
                .padding(.horizontal, 12)
                .frame(maxWidth: .infinity)
                .frame(height: 42)
            }
            .buttonStyle(.pressable(background: Sm.surface, pressedBackground: Sm.hover, cornerRadius: cornerRadius, scale: 0.98))
            .overlay { shape.strokeBorder(Sm.borderStrong, lineWidth: 1).allowsHitTesting(false) }
            .shadow(color: Color(light: 0x0D0F172A, dark: 0x40000000), radius: 1.5, x: 0, y: 1)
        } else {
            Button(action: action) {
                Text(L("sign_in"))
                    .font(.nf(15, weight: 600))
                    .foregroundStyle(Sm.onInk)
                    .lineLimit(1)
                    .padding(.horizontal, 12)
                    .frame(maxWidth: .infinity)
                    .frame(height: 44)
            }
            .buttonStyle(.pressable(background: Sm.ink, pressedBackground: Sm.inkHover, cornerRadius: cornerRadius, scale: 0.97))
        }
    }
}

/// 登录后的账号行（.notion-sidebar-action.profile-row，手机）：头像 22、名字、设置图标。
private struct AccountProfileRow: View {
    let user: AccountUser
    let glassStyle: Bool
    let action: () -> Void
    @Environment(\.nfChromePath) private var chromePath

    var body: some View {
        let name = user.rowName ?? L("account")
        let ink = (glassStyle && chromePath == .native) ? chromePath.primaryInk : Sm.text
        let gearInk = (glassStyle && chromePath == .native) ? chromePath.secondaryInk : Sm.faint
        Button(action: action) {
            HStack(spacing: 10) {
                UserAvatar(user: user, size: 24)
                Text(name)
                    .font(.nf(15, weight: glassStyle ? 520 : 480))
                    .foregroundStyle(ink)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
                LucideIcon(Lucide.settings, size: 15, color: gearInk)
            }
            .padding(.horizontal, glassStyle ? 12 : 8)
            .frame(height: glassStyle ? 42 : 44)
            .modifier(AccountProfileGlassModifier(enabled: glassStyle))
        }
        .buttonStyle(.pressable(
            pressedBackground: glassStyle ? nil : Sm.hover,
            cornerRadius: glassStyle ? 21 : 10,
            scale: (glassStyle && chromePath != .native) ? 0.97 : 1
        ))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(name + " · " + L("acct_settings"))
        .accessibilityAddTraits(.isButton)
    }
}

private struct AccountProfileGlassModifier: ViewModifier {
    let enabled: Bool

    func body(content: Content) -> some View {
        if enabled {
            content.nfGlassBackground(.interactive, in: Capsule(), solidFill: Sm.surface, stroke: Sm.border)
        } else {
            content
        }
    }
}

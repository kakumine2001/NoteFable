import ObjectiveC
import UIKit
import WebKit

// 去掉 WKWebView 自带的表单辅助栏（键盘上方的 ∧ ∨ ✓）。笔记编辑器的键盘上方是 App 自己画的编辑栏（NoteEditBar），
// 系统那一条既多余又挤占位置。各系统版本上哪一层的 `inputAccessoryView` 起作用说法不一，所以两层都做，而且都“找不到就什么也不做”：
//
// 1. [NoteEditorWKWebView]：WKWebView 的子类，自己的 `inputAccessoryView` 返回 nil（公开 API）。
// 2. [NoteEditorInputAccessory.suppress]：真正当第一响应者的是 WebView 里面的内容视图（私有类）。在 `scrollView.subviews` 里
//    按类名前缀 "WKContent" 找到它，类从实例上取（不写死、不拼私有类名），把这个类的 `inputAccessoryView` 读取方法换成：
//    标记为“藏起来”的实例（编辑器的 WebView、而且编辑栏正显示着）返回 nil，其它情况照旧调原来的实现。
//    - 每个类只换一次；不换实例的 isa（不用 `object_setClass`），不动别的方法。
//    - 标记是挂在内容视图上的关联对象，只有编辑器的 WebView 会被标上（[setHidden]），随视图一起释放。
//    - 找不到内容视图或这个方法（系统改了内部结构）时直接返回：辅助栏照旧出现，其它不受影响。

/// 笔记编辑器用的 WKWebView：在笔记页面上不要键盘上方的表单辅助栏（那里是编辑栏）。
/// 编辑栏只管笔记正文：AI 面板的输入框、白板的文字、幻灯片的文本框等地方没有编辑栏，这时照旧用系统的辅助栏（✓ 收起键盘）。
/// `hidesInputAccessory` 是要的状态；内容视图（私有类）上的标记由 [NoteEditorInputAccessory] 跟着它同步。
final class NoteEditorWKWebView: WKWebView {
    var hidesInputAccessory = false
    override var inputAccessoryView: UIView? { hidesInputAccessory ? nil : super.inputAccessoryView }
}

@MainActor
enum NoteEditorInputAccessory {
    /// 已经换过读取方法的类（一个进程里一般只有一个）。
    private static var patched: Set<ObjectIdentifier> = []

    /// 关联对象的键：一个进程内唯一、不变的地址（选择子是全局唯一的）。
    private static func flagKey() -> UnsafeRawPointer {
        unsafeBitCast(NSSelectorFromString("nf_editorHidesInputAccessory"), to: UnsafeRawPointer.self)
    }

    /// 藏 / 还系统的辅助栏。键盘开着时让它马上换。内容视图还没有时只记下来，装上读取方法时（[suppress]）再同步。
    static func setHidden(_ hidden: Bool, in webView: WKWebView) {
        (webView as? NoteEditorWKWebView)?.hidesInputAccessory = hidden
        sync(webView)
    }

    /// 把 WebView 上记着的状态同步到内容视图的标记上。
    private static func sync(_ webView: WKWebView) {
        guard let content = contentView(of: webView) else { return }
        let hidden = (webView as? NoteEditorWKWebView)?.hidesInputAccessory ?? false
        let key = flagKey()
        let current = (objc_getAssociatedObject(content, key) as? NSNumber)?.boolValue ?? false
        guard current != hidden else { return }
        objc_setAssociatedObject(content, key, NSNumber(value: hidden), .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        if content.isFirstResponder { content.reloadInputViews() }
    }

    private static func contentView(of webView: WKWebView) -> UIView? {
        webView.scrollView.subviews.first(where: { NSStringFromClass(type(of: $0)).hasPrefix("WKContent") })
    }

    /// 换掉 [webView] 的内容视图那个类的 `inputAccessoryView` 读取方法（每个类一次），之后由 [setHidden] 控制。可以重复调用。
    static func suppress(in webView: WKWebView) {
        guard let content = contentView(of: webView) else { return }
        let key = flagKey()
        // 内容视图可能比要的状态晚出现：每次都先同步一次标记。
        sync(webView)

        let contentClass: AnyClass = type(of: content)
        guard !patched.contains(ObjectIdentifier(contentClass)) else { return }
        let selector = #selector(getter: UIResponder.inputAccessoryView)
        guard let method = class_getInstanceMethod(contentClass, selector) else { return }
        patched.insert(ObjectIdentifier(contentClass))

        typealias Getter = @convention(c) (AnyObject, Selector) -> UIView?
        // 原来的实现：这个类自己的，或从父类（最终是 UIResponder）继承来的。
        let original = unsafeBitCast(method_getImplementation(method), to: Getter.self)
        let replacement: @convention(block) (AnyObject) -> UIView? = { object in
            if (objc_getAssociatedObject(object, key) as? NSNumber)?.boolValue == true { return nil }
            return original(object, selector)
        }
        let implementation = imp_implementationWithBlock(unsafeBitCast(replacement, to: AnyObject.self))
        // 这个类只是继承了这个方法时，在它自己身上加一个（不改父类的实现）；它自己有时才替换。
        if !class_addMethod(contentClass, selector, implementation, method_getTypeEncoding(method)) {
            method_setImplementation(method, implementation)
        }
    }
}

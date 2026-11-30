import ObjectiveC
import UIKit
import WebKit

// 去掉 WKWebView 自带的表单辅助栏（键盘上方的 ∧ ∨ ✓）。笔记编辑器的键盘上方是 App 自己画的编辑栏（NoteEditBar），
// 系统那一条既多余又挤占位置。各系统版本上哪一层的 `inputAccessoryView` 起作用说法不一，所以两层都做，而且都“找不到就什么也不做”：
//
// 1. [NoteEditorWKWebView]：WKWebView 的子类，自己的 `inputAccessoryView` 返回 nil（公开 API）。
// 2. [NoteEditorInputAccessory.suppress]：真正当第一响应者的是 WebView 里面的内容视图（私有类）。在 `scrollView.subviews` 里
//    按类名前缀 "WKContent" 找到它，类从实例上取（不写死、不拼私有类名），把这个类的 `inputAccessoryView` 读取方法换成：
//    带着我们标记的实例返回 nil，其它实例（别处的 WKWebView）照旧调原来的实现。
//    - 每个类只换一次；不换实例的 isa（不用 `object_setClass`），不动别的方法。
//    - 标记是挂在内容视图上的关联对象，只有编辑器的 WebView 会被标上，随视图一起释放。
//    - 找不到内容视图或这个方法（系统改了内部结构）时直接返回：辅助栏照旧出现，其它不受影响。

/// 笔记编辑器用的 WKWebView：不要键盘上方的表单辅助栏。
final class NoteEditorWKWebView: WKWebView {
    override var inputAccessoryView: UIView? { nil }
}

@MainActor
enum NoteEditorInputAccessory {
    /// 已经换过读取方法的类（一个进程里一般只有一个）。
    private static var patched: Set<ObjectIdentifier> = []

    /// 关联对象的键：一个进程内唯一、不变的地址（选择子是全局唯一的）。
    private static func flagKey() -> UnsafeRawPointer {
        unsafeBitCast(NSSelectorFromString("nf_editorHidesInputAccessory"), to: UnsafeRawPointer.self)
    }

    /// 让 [webView] 的内容视图不再提供表单辅助栏。可以重复调用。
    static func suppress(in webView: WKWebView) {
        guard let content = webView.scrollView.subviews.first(where: {
            NSStringFromClass(type(of: $0)).hasPrefix("WKContent")
        }) else { return }
        let key = flagKey()
        objc_setAssociatedObject(content, key, NSNumber(value: true), .OBJC_ASSOCIATION_RETAIN_NONATOMIC)

        let contentClass: AnyClass = type(of: content)
        guard !patched.contains(ObjectIdentifier(contentClass)) else { return }
        let selector = #selector(getter: UIResponder.inputAccessoryView)
        guard let method = class_getInstanceMethod(contentClass, selector) else { return }
        patched.insert(ObjectIdentifier(contentClass))

        typealias Getter = @convention(c) (AnyObject, Selector) -> UIView?
        // 原来的实现：这个类自己的，或从父类（最终是 UIResponder）继承来的。
        let original = unsafeBitCast(method_getImplementation(method), to: Getter.self)
        let replacement: @convention(block) (AnyObject) -> UIView? = { object in
            if objc_getAssociatedObject(object, key) != nil { return nil }
            return original(object, selector)
        }
        let implementation = imp_implementationWithBlock(unsafeBitCast(replacement, to: AnyObject.self))
        // 这个类只是继承了这个方法时，在它自己身上加一个（不改父类的实现）；它自己有时才替换。
        if !class_addMethod(contentClass, selector, implementation, method_getTypeEncoding(method)) {
            method_setImplementation(method, implementation)
        }
    }
}

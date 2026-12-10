import SwiftUI
import UIKit
import UIKit.UIGestureRecognizerSubclass

// 全屏图片查看器（由 RootView 呈现在标签栏、输入栏与宽屏常驻侧栏之上）：
// - iOS 18+ 使用 UIKit 原生缩放转场（`UIViewController.Transition.zoom`）：点击聊天图片卡片平滑展开，
//   1× 下支持全屏任意方向跟手下拉 / 斜滑缩回原卡片（与系统照片 / ChatGPT 一致），放大期间经
//   `interactiveDismissShouldBegin` 交还 `UIScrollView` 自由平移；
// - iOS 17 回退为 `.overFullScreen` + 二维跟手缩放下拉关闭（记录一致的原始点位位移，避免单位混用）；
// - 黑色全屏背景 + 图片自身矩形垫实色白底（透明 / 半透明 PNG 也能清晰显示）+ 白色状态栏内容；
// - UIScrollView 原生双指捏合（1×–5×，松手贴近 1× 自动吸附回 1×）、回弹、双击 1× ↔ 2.5× 与放大后平移；
// - 顶部安全区浮动控制栏（行首关闭圆钮，行尾保存圆钮 + 白色“分享”胶囊，RTL 自动镜像）；
// - 分享以原图字节写入临时文件（与 GeneratedImageSaver.fileName 同规则），iPad 锚定在分享按钮上弹出。

extension View {
    /// 挂在 RootView 上，随 `AppRouter.viewingImage` 开关全屏图片查看器。
    func imageViewerPresenter() -> some View {
        background(ImageViewerHostRepresentable().frame(width: 0, height: 0).allowsHitTesting(false))
    }

    /// 登记聊天图片卡片的位置与圆角，供 iOS 18+ 原生缩放转场展开与下滑缩回时对准来源卡片。
    func imageViewerSource(id: String, cornerRadius: CGFloat) -> some View {
        background(
            ImageViewerSourceAnchor(id: id, cornerRadius: cornerRadius)
                .allowsHitTesting(false)
        )
    }
}

/// 弱引用登记当前屏幕上可见的图片卡片锚点（按 `ViewerImage.id`），滚出屏幕或销毁后自动失效。
@MainActor
private final class ImageViewerSourceRegistry {
    static let shared = ImageViewerSourceRegistry()

    private final class WeakBox {
        weak var view: UIView?
        init(_ view: UIView) { self.view = view }
    }

    private var entries: [String: WeakBox] = [:]

    func register(_ view: UIView, for id: String) {
        entries[id] = WeakBox(view)
    }

    func unregister(_ view: UIView, for id: String) {
        if entries[id]?.view === view {
            entries.removeValue(forKey: id)
        }
    }

    func view(for id: String) -> UIView? {
        guard let box = entries[id] else { return nil }
        guard let view = box.view else {
            entries.removeValue(forKey: id)
            return nil
        }
        guard view.window != nil, !view.isHidden, view.alpha > 0.01,
              view.bounds.width > 1, view.bounds.height > 1 else {
            return nil
        }
        return view
    }
}

private struct ImageViewerSourceAnchor: UIViewRepresentable {
    let id: String
    let cornerRadius: CGFloat

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.backgroundColor = .clear
        view.isUserInteractionEnabled = false
        view.layer.cornerRadius = cornerRadius
        view.layer.cornerCurve = .continuous
        view.clipsToBounds = true
        context.coordinator.bind(view: view, id: id)
        return view
    }

    func updateUIView(_ uiView: UIView, context: Context) {
        uiView.layer.cornerRadius = cornerRadius
        context.coordinator.bind(view: uiView, id: id)
    }

    static func dismantleUIView(_ uiView: UIView, coordinator: Coordinator) {
        coordinator.unbind(view: uiView)
    }

    @MainActor
    final class Coordinator {
        private var currentId: String?

        func bind(view: UIView, id: String) {
            if let old = currentId, old != id {
                ImageViewerSourceRegistry.shared.unregister(view, for: old)
            }
            currentId = id
            ImageViewerSourceRegistry.shared.register(view, for: id)
        }

        func unbind(view: UIView) {
            if let old = currentId {
                ImageViewerSourceRegistry.shared.unregister(view, for: old)
                currentId = nil
            }
        }
    }
}

private struct ImageViewerHostRepresentable: UIViewControllerRepresentable {
    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeUIViewController(context: Context) -> ImageViewerHostViewController {
        let host = ImageViewerHostViewController()
        host.onWindowAttached = { [weak coordinator = context.coordinator] hostController in
            coordinator?.retryPendingPresentation(from: hostController)
        }
        return host
    }

    func updateUIViewController(_ host: ImageViewerHostViewController, context: Context) {
        let image = router.viewingImage
        let isRTL = app.language.isRightToLeft
        context.coordinator.sync(
            host: host,
            image: image,
            app: app,
            isRightToLeft: isRTL,
            onDismiss: { [weak router] in
                router?.closeImageViewer()
            }
        )
    }

    @MainActor
    final class Coordinator {
        private weak var presentedController: ImageViewerViewController?
        private var presentedImage: ViewerImage?
        private var pendingArgs: (image: ViewerImage, app: AppEnvironment, isRightToLeft: Bool, onDismiss: @MainActor () -> Void)?

        func sync(
            host: UIViewController,
            image: ViewerImage?,
            app: AppEnvironment,
            isRightToLeft: Bool,
            onDismiss: @escaping @MainActor () -> Void
        ) {
            if let image {
                if let current = presentedController, presentedImage == image {
                    pendingArgs = nil
                    if !current.isBeingDismissed {
                        current.updateLayoutDirection(isRightToLeft)
                    }
                    return
                }
                if let existing = presentedController, !existing.isBeingDismissed {
                    existing.dismiss(animated: false)
                    presentedController = nil
                    presentedImage = nil
                }
                guard let window = host.view.window,
                      let presenter = Self.topPresenter(from: window),
                      presenter.presentedViewController == nil
                else {
                    pendingArgs = (image, app, isRightToLeft, onDismiss)
                    return
                }
                pendingArgs = nil
                let usesNativeZoom: Bool
                if #available(iOS 18.0, *) {
                    usesNativeZoom = true
                } else {
                    usesNativeZoom = false
                }
                let viewer = ImageViewerViewController(
                    image: image,
                    app: app,
                    isRightToLeft: isRightToLeft,
                    usesNativeZoom: usesNativeZoom,
                    onDismiss: { [weak self] dismissedViewer in
                        guard let self, self.presentedController === dismissedViewer else { return }
                        let dismissedImage = self.presentedImage
                        self.presentedController = nil
                        self.presentedImage = nil
                        if self.pendingArgs?.image == dismissedImage {
                            self.pendingArgs = nil
                        }
                        onDismiss()
                    }
                )
                if #available(iOS 18.0, *) {
                    viewer.configureNativeZoomTransition(sourceId: image.id)
                }
                presentedController = viewer
                presentedImage = image
                presenter.present(viewer, animated: usesNativeZoom && !UIAccessibility.isReduceMotionEnabled)
            } else {
                pendingArgs = nil
                guard let existing = presentedController else { return }
                presentedController = nil
                presentedImage = nil
                if !existing.isBeingDismissed {
                    existing.dismiss(animated: false)
                }
            }
        }

        func retryPendingPresentation(from host: UIViewController) {
            guard let args = pendingArgs else { return }
            sync(
                host: host,
                image: args.image,
                app: args.app,
                isRightToLeft: args.isRightToLeft,
                onDismiss: args.onDismiss
            )
        }

        private static func topPresenter(from window: UIWindow) -> UIViewController? {
            var current: UIViewController? = window.rootViewController
            while let next = current?.presentedViewController, !next.isBeingDismissed {
                current = next
            }
            return current
        }
    }
}

private final class ImageViewerHostViewController: UIViewController {
    var onWindowAttached: (@MainActor (UIViewController) -> Void)?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .clear
        view.isUserInteractionEnabled = false
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        onWindowAttached?(self)
    }
}

/// iOS 17 回退下拉手势：在触摸起点记录宿主坐标系里的真实累计位移，
/// 避免 UIKit 滞后扣减导致 `translation` 归零并与 `velocity` 混用不同单位。
private final class ImageViewerDismissPanGestureRecognizer: UIPanGestureRecognizer {
    private var startLocationInView: CGPoint?
    private(set) var rawDeltaInView: CGPoint?

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesBegan(touches, with: event)
        if touches.count > 1 || (event.allTouches?.count ?? 0) > 1 {
            if state == .possible { state = .failed }
            return
        }
        if state == .possible, let touch = touches.first, let target = view {
            startLocationInView = touch.location(in: target)
            rawDeltaInView = .zero
        }
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        if let start = startLocationInView, let target = view, let touch = touches.first {
            let current = touch.location(in: target)
            rawDeltaInView = CGPoint(x: current.x - start.x, y: current.y - start.y)
        }
        super.touchesMoved(touches, with: event)
    }

    override func reset() {
        super.reset()
        startLocationInView = nil
        rawDeltaInView = nil
    }
}

@MainActor
private final class ImageViewerViewController: UIViewController, UIScrollViewDelegate, UIGestureRecognizerDelegate {
    private let viewerImage: ViewerImage
    private let app: AppEnvironment
    private var isRightToLeft: Bool
    private let usesNativeZoom: Bool
    private let onDismiss: @MainActor (ImageViewerViewController) -> Void

    private let backdropView = UIView()
    private let scrollView = UIScrollView()
    private let imageView = UIImageView()
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let topBar = UIView()
    private let closeButton = UIButton(type: .system)
    private let downloadButton = UIButton(type: .system)
    private let shareButton = UIButton(type: .system)
    private let trailingStack = UIStackView()

    private lazy var doubleTapGesture = UITapGestureRecognizer(target: self, action: #selector(handleDoubleTap(_:)))
    private lazy var dismissPanGesture = ImageViewerDismissPanGestureRecognizer(target: self, action: #selector(handleDismissPan(_:)))

    private var loadTask: Task<Void, Never>?
    private var shareTask: Task<Void, Never>?
    private var lastLayoutSize: CGSize = .zero
    private var didAnimateIn = false
    private var isClosing = false
    private var didNotifyDismiss = false

    init(
        image: ViewerImage,
        app: AppEnvironment,
        isRightToLeft: Bool,
        usesNativeZoom: Bool,
        onDismiss: @escaping @MainActor (ImageViewerViewController) -> Void
    ) {
        self.viewerImage = image
        self.app = app
        self.isRightToLeft = isRightToLeft
        self.usesNativeZoom = usesNativeZoom
        self.onDismiss = onDismiss
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = usesNativeZoom ? .fullScreen : .overFullScreen
        modalPresentationCapturesStatusBarAppearance = true
    }

    @available(iOS 18.0, *)
    func configureNativeZoomTransition(sourceId: String) {
        let options = UIViewController.Transition.ZoomOptions()
        options.dimmingColor = UIColor.black.withAlphaComponent(0.35)
        options.interactiveDismissShouldBegin = { [weak self] context in
            self?.shouldBeginInteractiveZoomDismiss(context: context) ?? false
        }
        preferredTransition = .zoom(options: options) { _ in
            ImageViewerSourceRegistry.shared.view(for: sourceId)
        }
    }

    @available(iOS 18.0, *)
    private func shouldBeginInteractiveZoomDismiss(
        context: UIViewController.Transition.ZoomOptions.InteractionContext
    ) -> Bool {
        guard !isClosing else { return false }
        guard context.willBegin else { return false }
        guard !scrollView.isZooming, !ImageViewerLogic.isZoomed(Double(scrollView.zoomScale)) else { return false }
        let topBarPoint = view.convert(context.location, to: topBar)
        if topBar.bounds.insetBy(dx: -8, dy: -8).contains(topBarPoint) {
            return false
        }
        return true
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override var canBecomeFirstResponder: Bool { true }

    override var keyCommands: [UIKeyCommand]? {
        [
            UIKeyCommand(
                input: UIKeyCommand.inputEscape,
                modifierFlags: [],
                action: #selector(handleCloseTap)
            ),
        ]
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = usesNativeZoom ? .black : .clear
        view.accessibilityViewIsModal = true
        updateLayoutDirection(isRightToLeft)

        setupBackdrop()
        setupScrollView()
        setupTopBar()
        setupGestures()
        loadImage()
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        setNeedsStatusBarAppearanceUpdate()
        guard !usesNativeZoom, !didAnimateIn else { return }
        didAnimateIn = true
        if !UIAccessibility.isReduceMotionEnabled {
            backdropView.alpha = 0
            topBar.alpha = 0
            scrollView.alpha = 0
            scrollView.transform = CGAffineTransform(scaleX: 0.96, y: 0.96)
        }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        becomeFirstResponder()
        syncScrollPanEnabled()
        guard !usesNativeZoom, !UIAccessibility.isReduceMotionEnabled, backdropView.alpha < 1 else { return }
        UIView.animate(withDuration: 0.2, delay: 0, options: [.curveEaseOut, .allowUserInteraction]) {
            self.backdropView.alpha = 1
            self.topBar.alpha = 1
            self.scrollView.alpha = 1
            self.scrollView.transform = .identity
        }
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        // Sharing presents UIActivityViewController over this viewer; only tear down on actual dismissal.
        guard isBeingDismissed else { return }
        loadTask?.cancel()
        loadTask = nil
        shareTask?.cancel()
        shareTask = nil
        scrollView.setZoomScale(CGFloat(ImageViewerLogic.minScale), animated: false)
        notifyDismissedIfNeeded()
    }

    private func notifyDismissedIfNeeded() {
        guard !didNotifyDismiss else { return }
        didNotifyDismiss = true
        onDismiss(self)
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let size = scrollView.bounds.size
        guard size.width > 0, size.height > 0 else { return }
        if size != lastLayoutSize {
            lastLayoutSize = size
            layoutImageForCurrentBounds(resetZoom: true)
        }
    }

    func updateLayoutDirection(_ rtl: Bool) {
        isRightToLeft = rtl
        let attribute: UISemanticContentAttribute = rtl ? .forceRightToLeft : .forceLeftToRight
        let direction: UITraitEnvironmentLayoutDirection = rtl ? .rightToLeft : .leftToRight
        view.semanticContentAttribute = attribute
        topBar.semanticContentAttribute = attribute
        trailingStack.semanticContentAttribute = attribute
        traitOverrides.layoutDirection = direction
    }

    // MARK: - Setup

    private func setupBackdrop() {
        backdropView.backgroundColor = .black
        backdropView.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(backdropView)
        NSLayoutConstraint.activate([
            backdropView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            backdropView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            backdropView.topAnchor.constraint(equalTo: view.topAnchor),
            backdropView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
    }

    private func setupScrollView() {
        scrollView.translatesAutoresizingMaskIntoConstraints = false
        scrollView.backgroundColor = .clear
        scrollView.delegate = self
        scrollView.minimumZoomScale = CGFloat(ImageViewerLogic.minScale)
        scrollView.maximumZoomScale = CGFloat(ImageViewerLogic.maxScale)
        scrollView.bouncesZoom = true
        scrollView.showsHorizontalScrollIndicator = false
        scrollView.showsVerticalScrollIndicator = false
        scrollView.contentInsetAdjustmentBehavior = .never
        scrollView.accessibilityIdentifier = "image-viewer.scroll"
        view.addSubview(scrollView)

        imageView.contentMode = .scaleAspectFit
        imageView.backgroundColor = .clear
        imageView.clipsToBounds = true
        imageView.layer.cornerRadius = 0
        imageView.isUserInteractionEnabled = true
        imageView.isAccessibilityElement = true
        imageView.accessibilityTraits = .image
        imageView.accessibilityLabel = viewerImage.alt?.isEmpty == false ? viewerImage.alt : L("generated_image")
        imageView.accessibilityIdentifier = "image-viewer.image"
        imageView.accessibilityValue = "100%"
        scrollView.addSubview(imageView)

        spinner.color = .white
        spinner.translatesAutoresizingMaskIntoConstraints = false
        spinner.hidesWhenStopped = true
        view.addSubview(spinner)

        NSLayoutConstraint.activate([
            scrollView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            scrollView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            scrollView.topAnchor.constraint(equalTo: view.topAnchor),
            scrollView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            spinner.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: view.centerYAnchor),
        ])
    }

    private func setupTopBar() {
        topBar.translatesAutoresizingMaskIntoConstraints = false
        topBar.backgroundColor = .clear
        view.addSubview(topBar)

        configureCircleButton(
            closeButton,
            icon: Lucide.x,
            label: L("close"),
            identifier: "image-viewer.close",
            action: #selector(handleCloseTap)
        )
        configureCircleButton(
            downloadButton,
            icon: Lucide.download,
            label: L("image_download"),
            identifier: "image-viewer.download",
            action: #selector(handleDownloadTap)
        )

        var shareConfig = UIButton.Configuration.filled()
        shareConfig.baseBackgroundColor = .white
        shareConfig.baseForegroundColor = UIColor(argb: 0xFF0F172A)
        shareConfig.cornerStyle = .capsule
        shareConfig.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 18, bottom: 0, trailing: 18)
        var titleAttr = AttributedString(L("share_action"))
        titleAttr.font = .systemFont(ofSize: 15, weight: .semibold)
        shareConfig.attributedTitle = titleAttr
        shareButton.configuration = shareConfig
        shareButton.translatesAutoresizingMaskIntoConstraints = false
        shareButton.accessibilityIdentifier = "image-viewer.share"
        shareButton.addTarget(self, action: #selector(handleShareTap), for: .touchUpInside)

        trailingStack.axis = .horizontal
        trailingStack.alignment = .center
        trailingStack.spacing = 10
        trailingStack.translatesAutoresizingMaskIntoConstraints = false
        trailingStack.addArrangedSubview(downloadButton)
        trailingStack.addArrangedSubview(shareButton)

        topBar.addSubview(closeButton)
        topBar.addSubview(trailingStack)

        NSLayoutConstraint.activate([
            topBar.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 12),
            topBar.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 16),
            topBar.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -16),
            topBar.heightAnchor.constraint(equalToConstant: 44),

            closeButton.leadingAnchor.constraint(equalTo: topBar.leadingAnchor),
            closeButton.centerYAnchor.constraint(equalTo: topBar.centerYAnchor),
            closeButton.widthAnchor.constraint(equalToConstant: 44),
            closeButton.heightAnchor.constraint(equalToConstant: 44),

            downloadButton.widthAnchor.constraint(equalToConstant: 44),
            downloadButton.heightAnchor.constraint(equalToConstant: 44),
            shareButton.heightAnchor.constraint(equalToConstant: 44),

            trailingStack.trailingAnchor.constraint(equalTo: topBar.trailingAnchor),
            trailingStack.centerYAnchor.constraint(equalTo: topBar.centerYAnchor),
        ])
    }

    private func configureCircleButton(
        _ button: UIButton,
        icon: [String],
        label: String,
        identifier: String,
        action: Selector
    ) {
        var config = UIButton.Configuration.filled()
        config.baseBackgroundColor = UIColor.white.withAlphaComponent(0.16)
        config.baseForegroundColor = .white
        config.cornerStyle = .capsule
        config.image = Self.lucideUIImage(icon, size: 20, strokeWidth: 2, color: .white)
        config.contentInsets = .zero
        button.configuration = config
        button.translatesAutoresizingMaskIntoConstraints = false
        button.accessibilityLabel = label
        button.accessibilityIdentifier = identifier
        button.addTarget(self, action: action, for: .touchUpInside)
    }

    private func setupGestures() {
        doubleTapGesture.numberOfTapsRequired = 2
        scrollView.addGestureRecognizer(doubleTapGesture)

        if !usesNativeZoom {
            dismissPanGesture.delegate = self
            dismissPanGesture.maximumNumberOfTouches = 1
            view.addGestureRecognizer(dismissPanGesture)
        }
    }

    // MARK: - Image Loading & Layout

    private func loadImage() {
        if let cached = RemoteImageLoader.cachedImage(viewerImage.dataUrl, app: app) {
            applyLoadedImage(cached)
            return
        }
        spinner.startAnimating()
        let path = viewerImage.dataUrl
        let app = self.app
        loadTask = Task { @MainActor [weak self] in
            let image: UIImage?
            if let url = URL(string: path), url.isFileURL {
                image = await Task.detached(priority: .userInitiated) {
                    UIImage(contentsOfFile: url.path)
                }.value
            } else {
                image = await RemoteImageLoader.image(path, app: app)
            }
            guard let self, !Task.isCancelled else { return }
            self.spinner.stopAnimating()
            if let image {
                self.applyLoadedImage(image)
            }
        }
    }

    private func applyLoadedImage(_ image: UIImage) {
        imageView.image = image
        // 仅在图片自身显示区域后垫不透明白底，避免透明 / 半透明 PNG 在黑底查看器里变黑发灰。
        imageView.backgroundColor = .white
        layoutImageForCurrentBounds(resetZoom: true)
    }

    private func layoutImageForCurrentBounds(resetZoom: Bool) {
        let boundsSize = scrollView.bounds.size
        guard boundsSize.width > 0, boundsSize.height > 0 else { return }
        if resetZoom {
            scrollView.setZoomScale(CGFloat(ImageViewerLogic.minScale), animated: false)
        }
        let sourceSize = imageView.image?.size ?? boundsSize
        let width = max(1, sourceSize.width)
        let height = max(1, sourceSize.height)
        let fitScale = min(boundsSize.width / width, boundsSize.height / height)
        let fitted = CGSize(width: width * fitScale, height: height * fitScale)
        imageView.frame = CGRect(origin: .zero, size: fitted)
        scrollView.contentSize = fitted
        updateImageInsets()
        updateZoomAccessibilityValue()
        syncScrollPanEnabled()
    }

    /// 1× 状态下关闭 scrollView 自身拖动手势（保持捏合缩放可用），避免吞掉下拉关闭手势。
    private func syncScrollPanEnabled() {
        let zoomed = ImageViewerLogic.isZoomed(Double(scrollView.zoomScale))
        scrollView.panGestureRecognizer.isEnabled = zoomed || scrollView.isZooming
    }

    private func updateImageInsets() {
        let boundsSize = scrollView.bounds.size
        let contentSize = scrollView.contentSize
        let insetX = max(0, (boundsSize.width - contentSize.width) / 2)
        let insetY = max(0, (boundsSize.height - contentSize.height) / 2)
        scrollView.contentInset = UIEdgeInsets(top: insetY, left: insetX, bottom: insetY, right: insetX)
    }

    private func updateZoomAccessibilityValue() {
        let pct = Int((scrollView.zoomScale * 100).rounded())
        imageView.accessibilityValue = "\(pct)%"
    }

    // MARK: - UIScrollViewDelegate

    func viewForZooming(in scrollView: UIScrollView) -> UIView? {
        imageView
    }

    func scrollViewWillBeginZooming(_ scrollView: UIScrollView, with view: UIView?) {
        scrollView.panGestureRecognizer.isEnabled = true
    }

    func scrollViewDidZoom(_ scrollView: UIScrollView) {
        updateImageInsets()
        updateZoomAccessibilityValue()
        syncScrollPanEnabled()
    }

    func scrollViewDidEndZooming(_ scrollView: UIScrollView, with view: UIView?, atScale scale: CGFloat) {
        let snapped = ImageViewerLogic.snapPinchReleaseScale(Double(scale))
        if snapped == ImageViewerLogic.minScale && ImageViewerLogic.isZoomed(Double(scale)) {
            let animated = !UIAccessibility.isReduceMotionEnabled
            scrollView.setZoomScale(CGFloat(ImageViewerLogic.minScale), animated: animated)
        }
        syncScrollPanEnabled()
    }

    // MARK: - Gestures

    @objc private func handleDoubleTap(_ gesture: UITapGestureRecognizer) {
        let animated = !UIAccessibility.isReduceMotionEnabled
        let targetScale = ImageViewerLogic.doubleTapTargetScale(currentScale: Double(scrollView.zoomScale))
        if !ImageViewerLogic.isZoomed(targetScale) {
            scrollView.setZoomScale(CGFloat(ImageViewerLogic.minScale), animated: animated)
            return
        }
        let tapPoint = gesture.location(in: imageView)
        let rect = ImageViewerLogic.doubleTapZoomRect(
            tapX: Double(tapPoint.x),
            tapY: Double(tapPoint.y),
            contentWidth: Double(imageView.bounds.width),
            contentHeight: Double(imageView.bounds.height),
            viewportWidth: Double(scrollView.bounds.width),
            viewportHeight: Double(scrollView.bounds.height),
            targetScale: targetScale
        )
        scrollView.zoom(
            to: CGRect(x: rect.x, y: rect.y, width: rect.width, height: rect.height),
            animated: animated
        )
    }

    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        guard gestureRecognizer === dismissPanGesture else { return true }
        guard !isClosing else { return false }
        guard !scrollView.isZooming, !ImageViewerLogic.isZoomed(Double(scrollView.zoomScale)) else { return false }
        let topBarPoint = gestureRecognizer.location(in: topBar)
        if topBar.bounds.insetBy(dx: -8, dy: -8).contains(topBarPoint) {
            return false
        }
        // 使用同一坐标单位判断方向（优先从触摸起点累计的位移，仅在两者皆为 0 时整体回退速度）。
        let rawDelta = dismissPanGesture.rawDeltaInView ?? dismissPanGesture.translation(in: view)
        let vector: CGPoint
        if rawDelta.x != 0 || rawDelta.y != 0 {
            vector = rawDelta
        } else {
            vector = dismissPanGesture.velocity(in: view)
        }
        return ImageViewerLogic.isDismissDragDirection(dx: Double(vector.x), dy: Double(vector.y))
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        false
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        gestureRecognizer === dismissPanGesture && otherGestureRecognizer === scrollView.panGestureRecognizer
    }

    @objc private func handleDismissPan(_ gesture: UIPanGestureRecognizer) {
        let translation = gesture.translation(in: view)
        let dragX = translation.x * 0.85
        let dragY = max(0, translation.y)
        let viewportHeight = Double(max(1, view.bounds.height))
        let dragDistance = hypot(dragX, dragY)

        switch gesture.state {
        case .began, .changed:
            let scale = CGFloat(ImageViewerLogic.dismissScale(dragX: Double(dragX), dragY: Double(dragY), viewportHeight: viewportHeight))
            scrollView.transform = CGAffineTransform(translationX: dragX, y: dragY).scaledBy(x: scale, y: scale)
            backdropView.alpha = CGFloat(ImageViewerLogic.backdropOpacity(dragX: Double(dragX), dragY: Double(dragY), viewportHeight: viewportHeight))
            topBar.alpha = max(0, 1 - dragDistance / 120)
        case .ended, .cancelled, .failed:
            let velocityY = Double(gesture.velocity(in: view).y)
            if gesture.state == .ended,
               ImageViewerLogic.shouldDismiss(dragY: Double(dragY), velocityY: velocityY, viewportHeight: viewportHeight)
            {
                closeViewer(dragOffset: CGPoint(x: dragX, y: dragY))
            } else {
                let reset = {
                    self.scrollView.transform = .identity
                    self.backdropView.alpha = 1
                    self.topBar.alpha = 1
                }
                if UIAccessibility.isReduceMotionEnabled {
                    reset()
                } else {
                    UIView.animate(
                        withDuration: 0.32,
                        delay: 0,
                        usingSpringWithDamping: 0.84,
                        initialSpringVelocity: 0.4,
                        options: [.allowUserInteraction],
                        animations: reset
                    )
                }
            }
        default:
            break
        }
    }

    // MARK: - Actions

    @objc private func handleCloseTap() {
        closeViewer(dragOffset: nil)
    }

    @objc private func handleDownloadTap() {
        GeneratedImageSaver.save(viewerImage.generatedImageDto, app: app)
    }

    @objc private func handleShareTap() {
        guard shareTask == nil else { return }
        shareButton.isEnabled = false
        let dto = viewerImage.generatedImageDto
        let app = self.app
        shareTask = Task { @MainActor [weak self] in
            defer {
                self?.shareButton.isEnabled = true
                self?.shareTask = nil
            }
            do {
                let loaded = try await GeneratedImageSaver.loadOriginalData(dto, app: app)
                guard let self, !Task.isCancelled else { return }
                let folder = FileManager.default.temporaryDirectory
                    .appendingPathComponent("notefable-share", isDirectory: true)
                    .appendingPathComponent(UUID().uuidString, isDirectory: true)
                let fileURL = folder.appendingPathComponent(loaded.fileName)
                try await Task.detached(priority: .userInitiated) {
                    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                    try loaded.data.write(to: fileURL, options: .atomic)
                }.value
                guard !Task.isCancelled,
                      !self.isClosing,
                      !self.isBeingDismissed,
                      self.view.window != nil,
                      self.presentedViewController == nil
                else {
                    try? FileManager.default.removeItem(at: folder)
                    return
                }
                let activity = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
                activity.completionWithItemsHandler = { _, _, _, _ in
                    try? FileManager.default.removeItem(at: folder)
                }
                if let popover = activity.popoverPresentationController {
                    popover.sourceView = self.shareButton
                    popover.sourceRect = self.shareButton.bounds
                    popover.permittedArrowDirections = .up
                }
                self.present(activity, animated: true)
            } catch {
                guard !Task.isCancelled else { return }
                Toast.show(L("request_failed", app.systemText.localize(chatFailureDetail(error))), long: true)
            }
        }
    }

    private func closeViewer(dragOffset: CGPoint?) {
        guard !isClosing else { return }
        isClosing = true
        shareTask?.cancel()
        shareTask = nil
        view.isUserInteractionEnabled = false

        if usesNativeZoom {
            dismiss(animated: !UIAccessibility.isReduceMotionEnabled) { [weak self] in
                Task { @MainActor in self?.notifyDismissedIfNeeded() }
            }
            return
        }

        let finish: @MainActor () -> Void = { [weak self] in
            guard let self else { return }
            self.dismiss(animated: false) { [weak self] in
                Task { @MainActor in self?.notifyDismissedIfNeeded() }
            }
        }

        if UIAccessibility.isReduceMotionEnabled {
            finish()
            return
        }

        let targetOffset = dragOffset.map { offset in
            CGPoint(x: offset.x, y: max(offset.y + 160, view.bounds.height * 0.45))
        }
        UIView.animate(
            withDuration: 0.15,
            delay: 0,
            options: [.curveEaseIn],
            animations: {
                self.backdropView.alpha = 0
                self.topBar.alpha = 0
                self.scrollView.alpha = 0
                if let targetOffset {
                    self.scrollView.transform = CGAffineTransform(translationX: targetOffset.x, y: targetOffset.y)
                        .scaledBy(x: 0.78, y: 0.78)
                } else {
                    self.scrollView.transform = CGAffineTransform(scaleX: 0.96, y: 0.96)
                }
            },
            completion: { _ in
                Task { @MainActor in finish() }
            }
        )
    }

    private static func lucideUIImage(_ paths: [String], size: CGFloat, strokeWidth: CGFloat, color: UIColor) -> UIImage {
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: size, height: size))
        return renderer.image { context in
            let cg = context.cgContext
            let scale = size / 24
            cg.scaleBy(x: scale, y: scale)
            cg.addPath(SVGPath.icon(paths).cgPath)
            cg.setStrokeColor(color.cgColor)
            cg.setLineWidth(strokeWidth)
            cg.setLineCap(.round)
            cg.setLineJoin(.round)
            cg.strokePath()
        }.withRenderingMode(.alwaysOriginal)
    }
}

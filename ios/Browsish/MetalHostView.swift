import QuartzCore
import UIKit

/// Backing view whose CoreAnimation layer is a `CAMetalLayer` driven directly by Rust `skia-safe`.
/// Sits directly behind the transparent `WKWebView` so the shared web chrome composites over it.
final class MetalHostView: UIView {
    override class var layerClass: AnyClass {
        CAMetalLayer.self
    }

    var metalLayer: CAMetalLayer {
        // Guaranteed by `layerClass` override above.
        layer as! CAMetalLayer
    }

    override init(frame: CGRect) {
        super.init(frame: frame)
        commonInit()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        commonInit()
    }

    private func commonInit() {
        isUserInteractionEnabled = false
        isOpaque = true
        backgroundColor = .clear
        isHidden = true
    }
}

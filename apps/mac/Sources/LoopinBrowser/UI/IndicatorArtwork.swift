import AppKit
import LoopinBrowserCore

extension NSColor {
    convenience init?(css: String) {
        guard let color = RGBAColor(hex: css) else { return nil }
        self.init(srgbRed: color.red, green: color.green, blue: color.blue, alpha: color.alpha)
    }
}

/// Draws the loopin toolbar button: the loop glyph, the activity dot and the
/// badge, the native counterpart of the extension's action icon
/// (`toolbar-icon.ts`) and badge (`activity.ts`).
enum IndicatorArtwork {
    static let canvas = NSSize(width: 32, height: 22)
    private static let glyphRect = NSRect(x: 3, y: 2, width: 18, height: 18)

    /// Redraws for the current appearance each time it is displayed.
    static func toolbarImage(for state: IndicatorState?) -> NSImage {
        let image = NSImage(size: canvas, flipped: true) { _ in
            drawGlyph(dot: state.flatMap { $0.dot.flatMap(NSColor.init(css:)) },
                      expanded: state?.isPulseExpanded ?? false)
            if let state, !state.badgeText.isEmpty {
                drawBadge(text: state.badgeText, color: NSColor(css: state.badgeColor) ?? .systemGreen)
            }
            return true
        }
        image.accessibilityDescription = state?.title ?? "loopin"
        return image
    }

    /// The loop: a 270° ring open towards the top right, a core, and a node in
    /// the opening that becomes the activity dot.
    private static func drawGlyph(dot: NSColor?, expanded: Bool) {
        let rect = glyphRect
        let center = NSPoint(x: rect.midX, y: rect.midY)
        let radius = rect.width * 0.3

        let ring = NSBezierPath()
        // Flipped coordinates: start at the top, sweep through left and bottom to the right.
        ring.appendArc(withCenter: center, radius: radius, startAngle: 270, endAngle: 0, clockwise: true)
        ring.lineWidth = 2.2
        ring.lineCapStyle = .round
        NSColor.labelColor.setStroke()
        ring.stroke()

        NSColor.labelColor.setFill()
        let core = rect.width * 0.08
        NSBezierPath(ovalIn: NSRect(x: center.x - core, y: center.y - core, width: core * 2, height: core * 2)).fill()

        let nodeCenter = NSPoint(x: rect.minX + rect.width * 0.76, y: rect.minY + rect.height * 0.24)
        guard let dot else {
            let node = rect.width * 0.11
            NSColor.systemGreen.setFill()
            NSBezierPath(ovalIn: NSRect(x: nodeCenter.x - node, y: nodeCenter.y - node, width: node * 2,
                                        height: node * 2)).fill()
            return
        }
        let dotRadius = expanded ? 3.6 : 3.1
        if expanded {
            dot.withAlphaComponent(0.35).setFill()
            let halo = dotRadius + 2.2
            NSBezierPath(ovalIn: NSRect(x: nodeCenter.x - halo, y: nodeCenter.y - halo, width: halo * 2,
                                        height: halo * 2)).fill()
        }
        NSColor.windowBackgroundColor.setFill()
        let rim = dotRadius + 1
        NSBezierPath(ovalIn: NSRect(x: nodeCenter.x - rim, y: nodeCenter.y - rim, width: rim * 2, height: rim * 2))
            .fill()
        dot.setFill()
        NSBezierPath(ovalIn: NSRect(x: nodeCenter.x - dotRadius, y: nodeCenter.y - dotRadius, width: dotRadius * 2,
                                    height: dotRadius * 2)).fill()
    }

    private static func drawBadge(text: String, color: NSColor) {
        let attributes: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 7.5, weight: .bold),
            .foregroundColor: NSColor.white,
        ]
        let label = NSAttributedString(string: text, attributes: attributes)
        let textSize = label.size()
        let height: CGFloat = 10
        let width = max(height, ceil(textSize.width) + 5)
        let badge = NSRect(x: canvas.width - width, y: canvas.height - height, width: width, height: height)
        color.setFill()
        NSBezierPath(roundedRect: badge, xRadius: height / 2, yRadius: height / 2).fill()
        label.draw(at: NSPoint(x: badge.midX - textSize.width / 2, y: badge.midY - textSize.height / 2))
    }
}

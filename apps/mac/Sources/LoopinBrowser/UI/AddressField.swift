import AppKit

/// The address bar: shows the selected tab's URL, takes a URL or search terms.
final class AddressField: NSTextField, NSTextFieldDelegate {
    /// Called with the text the user committed with Return.
    var onSubmit: ((String) -> Void)?
    /// Called when the user abandons editing with Escape.
    var onCancel: (() -> Void)?

    override init(frame: NSRect) {
        super.init(frame: frame)
        placeholderString = "Search or enter website name"
        bezelStyle = .roundedBezel
        lineBreakMode = .byTruncatingTail
        usesSingleLineMode = true
        cell?.isScrollable = true
        focusRingType = .default
        delegate = self
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    var isEditing: Bool { currentEditor() != nil }

    /// Shows `text` unless the user is typing.
    func display(_ text: String) {
        guard !isEditing else { return }
        stringValue = text
    }

    func focusAndSelectAll() {
        window?.makeFirstResponder(self)
        currentEditor()?.selectAll(nil)
    }

    override func becomeFirstResponder() -> Bool {
        let became = super.becomeFirstResponder()
        if became {
            // Select everything once the field editor is in place.
            DispatchQueue.main.async { [weak self] in self?.currentEditor()?.selectAll(nil) }
        }
        return became
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        switch selector {
        case #selector(NSResponder.insertNewline(_:)):
            onSubmit?(stringValue)
            return true
        case #selector(NSResponder.cancelOperation(_:)):
            onCancel?()
            return true
        default:
            return false
        }
    }
}

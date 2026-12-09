import AppKit
import CoreGraphics

let display = CGMainDisplayID()
let modes = (CGDisplayCopyAllDisplayModes(display, nil) as? [CGDisplayMode] ?? []).filter { $0.isUsableForDesktopGUI() }
guard let largest = modes.max(by: { $0.width * $0.height < $1.width * $1.height }) else {
    fatalError("the main display offers no desktop mode")
}
var config: CGDisplayConfigRef?
guard CGBeginDisplayConfiguration(&config) == .success,
      CGConfigureDisplayWithDisplayMode(config, display, largest, nil) == .success,
      CGCompleteDisplayConfiguration(config, .permanently) == .success
else {
    fatalError("the main display does not switch to \(largest.width)x\(largest.height)")
}
print("display \(largest.width)x\(largest.height), visible \(NSScreen.main?.visibleFrame ?? .zero)")

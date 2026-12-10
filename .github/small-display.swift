import AppKit
import CoreGraphics

let display = CGMainDisplayID()
let modes = (CGDisplayCopyAllDisplayModes(display, nil) as? [CGDisplayMode] ?? []).filter { $0.isUsableForDesktopGUI() }
guard let small = modes.filter({ $0.width >= 1024 && $0.height < 800 }).max(by: { $0.width * $0.height < $1.width * $1.height }) else {
    print("no desktop mode at least 1024 wide and below 800 high: \(modes.map { "\($0.width)x\($0.height)" }), visible \(NSScreen.main?.visibleFrame ?? .zero)")
    exit(0)
}
var config: CGDisplayConfigRef?
guard CGBeginDisplayConfiguration(&config) == .success,
      CGConfigureDisplayWithDisplayMode(config, display, small, nil) == .success,
      CGCompleteDisplayConfiguration(config, .permanently) == .success
else {
    fatalError("the main display does not switch to \(small.width)x\(small.height)")
}
print("display \(small.width)x\(small.height), visible \(NSScreen.main?.visibleFrame ?? .zero)")

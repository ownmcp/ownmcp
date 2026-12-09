import AppKit
import CoreGraphics

let display = CGMainDisplayID()
let options = [kCGDisplayShowDuplicateLowResolutionModes: kCFBooleanTrue] as CFDictionary
let modes = (CGDisplayCopyAllDisplayModes(display, options) as? [CGDisplayMode]) ?? []
for mode in modes {
    print("mode", mode.width, mode.height, mode.pixelWidth, mode.pixelHeight, mode.refreshRate, mode.isUsableForDesktopGUI())
}
let current = CGDisplayCopyDisplayMode(display)!
print("current", current.width, current.height, current.pixelWidth, current.pixelHeight)
print("online displays", CGDisplayBounds(display))
let larger = modes.filter { $0.isUsableForDesktopGUI() && $0.width * $0.height > current.width * current.height }
if let best = larger.max(by: { $0.width * $0.height < $1.width * $1.height }) {
    var config: CGDisplayConfigRef?
    print("begin", CGBeginDisplayConfiguration(&config).rawValue)
    print("configure", CGConfigureDisplayWithDisplayMode(config, display, best, nil).rawValue)
    print("complete", CGCompleteDisplayConfiguration(config, .permanently).rawValue, best.width, best.height)
} else {
    print("no larger mode")
}
let now = CGDisplayCopyDisplayMode(display)!
print("now", now.width, now.height)
if let screen = NSScreen.main {
    print("frame", screen.frame, "visible", screen.visibleFrame)
}

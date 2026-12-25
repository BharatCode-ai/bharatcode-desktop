import AppKit

// This accessory owns only the preview's launcher. The nested Rune app
// owns the window, Dock entry and Cmd-Q. No account data or URL schemes
// are registered with the system by this bootstrap.
final class Launcher: NSObject, NSApplicationDelegate {
    private let service = Process()
    private var window: NSWindow?
    private let nativeID = "ai.bharatcode.desktop.preview"
    private var stopping = false

    func applicationDidFinishLaunching(_ note: Notification) {
        let helper = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/BharatCode-Preview")
        let change = CommandLine.arguments.contains("--switch-account") || NSEvent.modifierFlags.contains(.option)
        service.executableURL = helper
        service.arguments = change ? ["--switch-account"] : []
        service.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
        service.standardInput = FileHandle.nullDevice
        service.standardOutput = FileHandle.nullDevice
        service.standardError = FileHandle.nullDevice
        service.terminationHandler = { task in
            let failed = task.terminationStatus != 0
            DispatchQueue.main.async { self.finish(failed) }
        }
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(started(_:)), name: NSWorkspace.didLaunchApplicationNotification, object: nil
        )
        do {
            try service.run()
        } catch {
            finish(true)
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) {
            if self.service.isRunning && self.native == nil && !self.stopping { self.showStatus() }
        }
    }

    private var native: NSRunningApplication? {
        NSRunningApplication.runningApplications(withBundleIdentifier: nativeID).first
    }

    private func showStatus() {
        if window == nil {
            let panel = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 414, height: 120),
                                 styleMask: [.titled], backing: .buffered, defer: false)
            panel.title = "BharatCode Rust Preview"
            let title = NSTextField(labelWithString: "Opening your preview…")
            title.font = .boldSystemFont(ofSize: 15)
            title.frame = NSRect(x: 22, y: 73, width: 370, height: 22)
            let detail = NSTextField(wrappingLabelWithString:
                "If a browser window opens, complete BharatCode sign-in there. Your chats will open automatically.")
            detail.frame = NSRect(x: 22, y: 17, width: 370, height: 48)
            panel.contentView?.addSubview(title)
            panel.contentView?.addSubview(detail)
            panel.center()
            window = panel
        }
        window?.orderFrontRegardless()
    }

    @objc private func started(_ note: Notification) {
        guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
              app.bundleIdentifier == nativeID else { return }
        window?.orderOut(nil)
        app.activate(options: [.activateAllWindows])
    }

    func applicationShouldHandleReopen(_ app: NSApplication, hasVisibleWindows: Bool) -> Bool {
        if let desktop = native {
            desktop.activate(options: [.activateAllWindows])
        } else if service.isRunning && !stopping {
            showStatus()
        }
        return false
    }

    private func finish(_ failed: Bool) {
        stopping = true
        window?.orderOut(nil)
        if failed {
            let alert = NSAlert()
            alert.messageText = "BharatCode Rust Preview couldn’t open"
            alert.informativeText = "Finish any other BharatCode sign-in, check your connection, then reopen the preview. To switch accounts, hold Option while opening it. Your stable app is unchanged."
            NSApp.activate(ignoringOtherApps: true)
            alert.runModal()
        }
        NSApp.terminate(nil)
    }
}

let app = NSApplication.shared
let launcher = Launcher()
app.delegate = launcher
app.run()

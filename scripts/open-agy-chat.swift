// Select Antigravity's own sidebar link, then verify the visible conversation URL.
import AppKit
import ApplicationServices

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var result: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &result) == .success else { return nil }
    return result
}

func find(_ root: AXUIElement, matching: (AXUIElement, String) -> Bool) -> AXUIElement? {
    var queue = [root]
    var index = 0
    while index < queue.count && index < 1200 {
        let node = queue[index]
        index += 1
        let role = attribute(node, kAXRoleAttribute) as? String ?? ""
        if matching(node, role) { return node }
        // Conversation transcripts can contain thousands of elements. Navigation lives outside them.
        if attribute(node, kAXDescriptionAttribute) as? String == "Conversation turns" { continue }
        if let children = attribute(node, kAXChildrenAttribute) as? [AXUIElement] {
            queue.append(contentsOf: children)
        }
    }
    return nil
}

func matchesChat(_ node: AXUIElement, _ id: String) -> Bool {
    guard let url = attribute(node, kAXURLAttribute) as? URL,
          ["127.0.0.1", "localhost", "[::1]"].contains(url.host ?? "") else { return false }
    return url.path == "/c/" + id
}

func selectChat(_ id: String) -> String {
    guard UUID(uuidString: id) != nil else { return "missing" }
    guard AXIsProcessTrusted() else { return "permission" }
    guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.antigravity").first else { return "missing" }
    let root = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(root, 0.5)
    // Electron may initially expose only the window frame.
    AXUIElementSetAttributeValue(root, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    let deadline = Date().addingTimeInterval(4)
    var clicked = false
    repeat {
        if let window = attribute(root, kAXFocusedWindowAttribute),
           CFGetTypeID(window) == AXUIElementGetTypeID() {
            let win = window as! AXUIElement
            if let page = find(win, matching: { node, role in
                guard role == "AXWebArea", let url = attribute(node, kAXURLAttribute) as? URL else { return false }
                return ["127.0.0.1", "localhost", "[::1]"].contains(url.host ?? "")
            }) {
                if matchesChat(page, id) { return "opened" }
                if !clicked, let sidebar = find(page, matching: { node, _ in
                    attribute(node, kAXDescriptionAttribute) as? String == "Sidebar" ||
                        attribute(node, kAXTitleAttribute) as? String == "Sidebar"
                }), let link = find(sidebar, matching: { node, role in
                    role == "AXLink" && matchesChat(node, id)
                }) {
                    clicked = AXUIElementPerformAction(link, kAXPressAction as CFString) == .success
                }
            }
        }
        Thread.sleep(forTimeInterval: 0.12)
    } while Date() < deadline
    return "missing"
}

print(selectChat(CommandLine.arguments.last ?? ""))

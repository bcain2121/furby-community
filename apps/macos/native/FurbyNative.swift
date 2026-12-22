import Foundation
import AppKit
import Security
import UserNotifications
import AVFoundation
import ImageIO
import CoreMedia
import PDFKit

private func text(_ value: UnsafePointer<CChar>?) -> String { value.map { String(cString: $0) } ?? "" }
private func allocated(_ value: String) -> UnsafeMutablePointer<CChar>? { strdup(value) }
private func service(_ namespace: String) -> String { "app.furby.desktop.session." + namespace }
@_cdecl("furby_native_free") public func nativeFree(_ value: UnsafeMutableRawPointer?) { free(value) }
@_cdecl("furby_keychain_save") public func keychainSave(_ namespace: UnsafePointer<CChar>?, _ value: UnsafePointer<CChar>?) -> Int32 {
    let query: [String:Any] = [kSecClass as String:kSecClassGenericPassword, kSecAttrService as String:service(text(namespace)), kSecAttrAccount as String:"paired-device"]
    let data=Data(text(value).utf8)
    let status=SecItemUpdate(query as CFDictionary,[kSecValueData as String:data] as CFDictionary)
    if status == errSecSuccess { return 0 }
    guard status == errSecItemNotFound else { return status }
    var entry=query; entry[kSecValueData as String]=data; entry[kSecAttrAccessible as String]=kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    return SecItemAdd(entry as CFDictionary,nil)
}
@_cdecl("furby_keychain_load") public func keychainLoad(_ namespace: UnsafePointer<CChar>?) -> UnsafeMutablePointer<CChar>? {
    let query: [String:Any] = [kSecClass as String:kSecClassGenericPassword,kSecAttrService as String:service(text(namespace)),kSecAttrAccount as String:"paired-device",kSecReturnData as String:true,kSecMatchLimit as String:kSecMatchLimitOne]
    var result: CFTypeRef?
    let status=SecItemCopyMatching(query as CFDictionary,&result)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess,let bytes=result as? Data,let value=String(data:bytes,encoding:.utf8) else { return allocated("{\"keychainError\":\(status)}") }
    return allocated(value)
}
@_cdecl("furby_keychain_clear") public func keychainClear(_ namespace: UnsafePointer<CChar>?) -> Int32 {
    let query: [String:Any] = [kSecClass as String:kSecClassGenericPassword,kSecAttrService as String:service(text(namespace)),kSecAttrAccount as String:"paired-device"]
    let status=SecItemDelete(query as CFDictionary); return status == errSecItemNotFound ? 0 : status
}

private typealias NativeCallback = @convention(c) (UnsafePointer<CChar>?) -> Void
private var notificationCallback: NativeCallback?
private var authorization: Int32 = -1
private var authorizationGeneration: Int64 = 0
private var authorizationCompletedGeneration: Int64 = 0
private let authorizationLock=NSLock()
private func finishAuthorization(_ generation:Int64,_ value:Int32) {
    authorizationLock.lock();defer{authorizationLock.unlock()}
    // A slower old query must never replace the newest permission observation.
    guard generation == authorizationGeneration else { return }
    authorization=value;authorizationCompletedGeneration=generation
}
private func getAuthorization()->Int32 { authorizationLock.lock();defer{authorizationLock.unlock()};return authorization }
@discardableResult private func refreshAuthorization(force:Bool=false)->Int64 {
    authorizationLock.lock()
    if !force && authorizationCompletedGeneration < authorizationGeneration {
        let generation=authorizationGeneration;authorizationLock.unlock();return generation
    }
    authorizationGeneration += 1
    let generation=authorizationGeneration
    authorizationLock.unlock()
    guard Bundle.main.bundleIdentifier != nil else { finishAuthorization(generation,-2);return generation }
    UNUserNotificationCenter.current().getNotificationSettings { settings in finishAuthorization(generation,(settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional) ? 1 : 0) }
    return generation
}
private class Notifications: NSObject,UNUserNotificationCenterDelegate {
    func userNotificationCenter(_ center: UNUserNotificationCenter,willPresent notification: UNNotification,withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) { completionHandler([.banner,.sound,.list]) }
    func userNotificationCenter(_ center: UNUserNotificationCenter,didReceive response: UNNotificationResponse,withCompletionHandler completionHandler: @escaping () -> Void) {
        if let route=response.notification.request.content.userInfo["route"] as? String { route.withCString { notificationCallback?($0) } }
        DispatchQueue.main.async { NSApp.activate(ignoringOtherApps:true) };completionHandler()
    }
}
private let notifications=Notifications()
@_cdecl("furby_notification_initialize") public func notificationInitialize(_ callback: (@convention(c) (UnsafePointer<CChar>?) -> Void)?) {
    notificationCallback=callback
    guard Bundle.main.bundleIdentifier != nil else { refreshAuthorization(force:true); return }
    DispatchQueue.main.async { UNUserNotificationCenter.current().delegate=notifications;refreshAuthorization() }
}
@_cdecl("furby_notification_status") public func notificationStatus() -> Int32 { refreshAuthorization();return getAuthorization() }
// Restore requires a result from this fresh request or a newer one, never a cached denial.
@_cdecl("furby_notification_refresh") public func notificationRefresh() -> Int64 { refreshAuthorization(force:true) }
@_cdecl("furby_notification_status_for_refresh") public func notificationStatusForRefresh(_ generation:Int64) -> Int32 {
    authorizationLock.lock();defer{authorizationLock.unlock()}
    return generation > 0 && authorizationCompletedGeneration >= generation ? authorization : -1
}
@_cdecl("furby_notification_authorize") public func notificationAuthorize() {
    guard Bundle.main.bundleIdentifier != nil else { return }
    DispatchQueue.main.async { UNUserNotificationCenter.current().requestAuthorization(options:[.alert,.badge,.sound]) { _,_ in _ = refreshAuthorization(force:true) } }
}
private var deliverySequence: Int64 = 0
private var deliveryOutcomes: [Int64: Int32] = [:]
private let deliveryLock = NSLock()
@_cdecl("furby_notification_enqueue") public func notificationEnqueue(_ id:UnsafePointer<CChar>?,_ title:UnsafePointer<CChar>?,_ body:UnsafePointer<CChar>?,_ route:UnsafePointer<CChar>?) -> Int64 {
    guard Bundle.main.bundleIdentifier != nil, getAuthorization()==1 else { return -1 }
    let key=text(id),heading=text(title),message=text(body),destination=text(route)
    guard !key.isEmpty else { return -3 }
    let content=UNMutableNotificationContent();content.title=heading;content.body=message;content.sound = .default;content.userInfo=["route":destination]
    deliveryLock.lock()
    if deliveryOutcomes.count > 256 { deliveryOutcomes.removeAll() }
    deliverySequence += 1
    let token = deliverySequence
    deliveryOutcomes[token] = 1
    deliveryLock.unlock()
    UNUserNotificationCenter.current().add(UNNotificationRequest(identifier:key,content:content,trigger:nil)) { error in
        deliveryLock.lock()
        deliveryOutcomes[token] = error == nil ? 0 : -3
        deliveryLock.unlock()
    }
    return token
}
@_cdecl("furby_notification_delivery_status") public func notificationDeliveryStatus(_ token:Int64) -> Int32 {
    deliveryLock.lock();defer{deliveryLock.unlock()}
    guard let status = deliveryOutcomes[token] else { return -3 }
    if status != 1 { deliveryOutcomes.removeValue(forKey: token) }
    return status
}
@_cdecl("furby_notification_post") public func notificationPost(_ id:UnsafePointer<CChar>?,_ title:UnsafePointer<CChar>?,_ body:UnsafePointer<CChar>?,_ route:UnsafePointer<CChar>?) -> Int32 {
    return notificationEnqueue(id,title,body,route) > 0 ? 0 : -1
}
@_cdecl("furby_private_window") public func privateWindow(_ enabled:Int32) { DispatchQueue.main.async { for window in NSApp.windows { window.sharingType = enabled==1 ? .none : .readOnly } } }
@_cdecl("furby_microphone_status") public func microphoneStatus() -> Int32 {
    switch AVCaptureDevice.authorizationStatus(for:.audio) { case .authorized:return 1;case .notDetermined:return 0;default:return -1 }
}
@_cdecl("furby_microphone_authorize") public func microphoneAuthorize() { AVCaptureDevice.requestAccess(for:.audio) { _ in } }
@_cdecl("furby_application_icon") public func applicationIcon(_ path:UnsafePointer<CChar>?) {
    let file=text(path)
    // Update the live Dock icon without modifying the signed application bundle.
    DispatchQueue.main.async { if let image=NSImage(contentsOfFile:file) { NSApp.applicationIconImage=image } }
}
@_cdecl("furby_activate") public func activate() { DispatchQueue.main.async { NSApp.activate(ignoringOtherApps:true);NSApp.windows.first(where:{$0.canBecomeKey})?.makeKeyAndOrderFront(nil) } }
private var sharePicker:NSSharingServicePicker?
@_cdecl("furby_share_file") public func shareFile(_ path:UnsafePointer<CChar>?) {
    let url=URL(fileURLWithPath:text(path))
    DispatchQueue.main.async { guard let view=NSApp.keyWindow?.contentView else { return };let picker=NSSharingServicePicker(items:[url]);sharePicker=picker;picker.show(relativeTo:NSRect(x:view.bounds.midX,y:24,width:1,height:1),of:view,preferredEdge:.minY) }
}
@_cdecl("furby_image_thumbnail") public func imageThumbnail(_ path:UnsafePointer<CChar>?,_ output:UnsafePointer<CChar>?,_ maximum:Int32)->Int32 {
    let sourceURL=URL(fileURLWithPath:text(path)),outputURL=URL(fileURLWithPath:text(output))
    guard maximum>0 && maximum<=2048,let size=try? sourceURL.resourceValues(forKeys:[.fileSizeKey]).fileSize,size<=32*1024*1024,
          let source=CGImageSourceCreateWithURL(sourceURL as CFURL,nil),let properties=CGImageSourceCopyPropertiesAtIndex(source,0,nil) as? [CFString:Any],
          let width=properties[kCGImagePropertyPixelWidth] as? Int,let height=properties[kCGImagePropertyPixelHeight] as? Int,width>0,height>0,width<=100_000_000/height else { return -1 }
    let options:[CFString:Any]=[kCGImageSourceCreateThumbnailFromImageAlways:true,kCGImageSourceThumbnailMaxPixelSize:maximum,kCGImageSourceCreateThumbnailWithTransform:true,kCGImageSourceShouldCacheImmediately:true]
    guard let image=CGImageSourceCreateThumbnailAtIndex(source,0,options as CFDictionary),let destination=CGImageDestinationCreateWithURL(outputURL as CFURL,"public.png" as CFString,1,nil) else { return -2 }
    CGImageDestinationAddImage(destination,image,nil);return CGImageDestinationFinalize(destination) ? 0 : -3
}


// App-wide accessibility preference; observing it does not modify system settings.
private var motionObserver:NSObjectProtocol?
private var motionCallback:(@convention(c) (Int32)->Void)?
@_cdecl("furby_motion_observe") public func motionObserve(_ callback:(@convention(c) (Int32)->Void)?) {
    DispatchQueue.main.async {
        let workspace=NSWorkspace.shared
        if let previous=motionObserver { workspace.notificationCenter.removeObserver(previous) }
        motionCallback=callback
        func report(){motionCallback?(workspace.accessibilityDisplayShouldReduceMotion ? 1 : 0)}
        report()
        motionObserver=workspace.notificationCenter.addObserver(forName:NSWorkspace.accessibilityDisplayOptionsDidChangeNotification,object:nil,queue:.main){_ in report()}
    }
}

// Follow the system only when the owner selects it; the default remains dark.
@_cdecl("furby_theme_apply") public func themeApply(_ followSystem:Int32) {
    DispatchQueue.main.async {
        NSApp.appearance = followSystem == 1 ? nil : NSAppearance(named: .darkAqua)
    }
}

// Observe AppKit's actual appearance, including live changes while following the system.
private var themeObserver:NSKeyValueObservation?
private var themeCallback:(@convention(c) (Int32)->Void)?
@_cdecl("furby_theme_observe") public func themeObserve(_ callback:(@convention(c) (Int32)->Void)?) {
    DispatchQueue.main.async {
        themeCallback=callback
        themeObserver=NSApp.observe(\.effectiveAppearance, options:[.initial,.new]) { app,_ in
            let dark=app.effectiveAppearance.bestMatch(from:[.darkAqua,.aqua]) == .darkAqua
            themeCallback?(dark ? 1 : 0)
        }
    }
}


@_cdecl("furby_pdf_render") public func pdfRender(_ path:UnsafePointer<CChar>?, _ page:Int32, _ output:UnsafePointer<CChar>?) -> Int32 {
    let sourceURL = URL(fileURLWithPath: text(path)), outputURL = URL(fileURLWithPath: text(output))
    guard let size = try? sourceURL.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > 0, size <= 64 * 1024 * 1024,
          let pdf = PDFDocument(url: sourceURL), !pdf.isLocked,
          pdf.pageCount >= 1 && pdf.pageCount <= 500,
          page >= 0 && Int(page) < pdf.pageCount,
          let pdfPage = pdf.page(at: Int(page)) else { return -1 }
    let box = pdfPage.bounds(for: .cropBox)
    guard box.width > 0 && box.height > 0 else { return -2 }
    let scale = min(1024.0 / box.width, 1024.0 / box.height)
    let outW = max(1, Int((box.width * scale).rounded()))
    let outH = max(1, Int((box.height * scale).rounded()))
    guard let ctx = CGContext(
        data: nil,
        width: outW,
        height: outH,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { return -3 }
    ctx.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
    ctx.fill(CGRect(x: 0, y: 0, width: outW, height: outH))
    ctx.saveGState()
    ctx.scaleBy(x: scale, y: scale)
    ctx.translateBy(x: -box.origin.x, y: -box.origin.y)
    pdfPage.draw(with: .cropBox, to: ctx)
    ctx.restoreGState()
    guard let image = ctx.makeImage(),
          let dest = CGImageDestinationCreateWithURL(outputURL as CFURL, "public.png" as CFString, 1, nil) else { return -4 }
    CGImageDestinationAddImage(dest, image, nil)
    return CGImageDestinationFinalize(dest) ? Int32(pdf.pageCount) : -5
}

@_cdecl("furby_pdf_create_blank") public func pdfCreateBlank(_ output:UnsafePointer<CChar>?, _ pages:Int32) -> Int32 {
    guard pages >= 1 && pages <= 500 else { return -1 }
    let outputURL = URL(fileURLWithPath: text(output))
    var mediaBox = CGRect(x: 0, y: 0, width: 612, height: 792)
    guard let ctx = CGContext(outputURL as CFURL, mediaBox: &mediaBox, nil) else { return -2 }
    for _ in 0..<pages {
        ctx.beginPDFPage(nil)
        ctx.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
        ctx.fill(mediaBox)
        ctx.endPDFPage()
    }
    ctx.closePDF()
    return 0
}

private final class NativeMediaEntry {
    let asset: AVURLAsset
    let item: AVPlayerItem
    let player: AVPlayer
    let generator: AVAssetImageGenerator?
    let durationMs: Int64
    let videoWidth: Int32
    var ended: Bool = false
    var observer: NSObjectProtocol?

    init(asset: AVURLAsset, item: AVPlayerItem, player: AVPlayer, generator: AVAssetImageGenerator?, durationMs: Int64, videoWidth: Int32) {
        self.asset = asset
        self.item = item
        self.player = player
        self.generator = generator
        self.durationMs = durationMs
        self.videoWidth = videoWidth
    }
}

private var mediaSequence: Int64 = 0
private var mediaEntries: [Int64: NativeMediaEntry] = [:]
private let mediaLock = NSLock()

@_cdecl("furby_media_open") public func mediaOpen(_ path:UnsafePointer<CChar>?) -> Int64 {
    let url = URL(fileURLWithPath: text(path))
    guard FileManager.default.fileExists(atPath: url.path) else { return -1 }
    let asset = AVURLAsset(url: url, options: [AVURLAssetPreferPreciseDurationAndTimingKey: true])
    let semaphore = DispatchSemaphore(value: 0)
    asset.loadValuesAsynchronously(forKeys: ["playable", "duration", "tracks"]) {
        semaphore.signal()
    }
    guard semaphore.wait(timeout: .now() + .seconds(10)) == .success else {
        asset.cancelLoading()
        return -2
    }
    guard asset.statusOfValue(forKey: "playable", error: nil) == .loaded, asset.isPlayable else { return -3 }
    let videoTracks = asset.tracks(withMediaType: .video)
    let audioTracks = asset.tracks(withMediaType: .audio)
    guard !videoTracks.isEmpty || !audioTracks.isEmpty else { return -4 }
    var videoWidth: Int32 = 0
    var generator: AVAssetImageGenerator? = nil
    if let vTrack = videoTracks.first {
        let transformed = vTrack.naturalSize.applying(vTrack.preferredTransform)
        videoWidth = max(1, Int32(abs(transformed.width).rounded()))
        let gen = AVAssetImageGenerator(asset: asset)
        gen.appliesPreferredTrackTransform = true
        gen.maximumSize = CGSize(width: 960, height: 540)
        gen.requestedTimeToleranceBefore = CMTime(value: 1, timescale: 10)
        gen.requestedTimeToleranceAfter = CMTime(value: 1, timescale: 10)
        guard (try? gen.copyCGImage(at: .zero, actualTime: nil)) != nil else { return -5 }
        generator = gen
    }
    let seconds = CMTimeGetSeconds(asset.duration)
    let durationMs = (seconds.isFinite && seconds > 0) ? Int64((seconds * 1000.0).rounded()) : 0
    let item = AVPlayerItem(asset: asset)
    let player = AVPlayer(playerItem: item)
    player.actionAtItemEnd = .pause
    let entry = NativeMediaEntry(asset: asset, item: item, player: player, generator: generator, durationMs: durationMs, videoWidth: videoWidth)
    mediaLock.lock()
    mediaSequence += 1
    let handle = mediaSequence
    entry.observer = NotificationCenter.default.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: nil) { _ in
        mediaLock.lock()
        mediaEntries[handle]?.ended = true
        mediaLock.unlock()
    }
    mediaEntries[handle] = entry
    mediaLock.unlock()
    return handle
}

@_cdecl("furby_media_duration_ms") public func mediaDurationMs(_ handle:Int64) -> Int64 {
    mediaLock.lock(); defer { mediaLock.unlock() }
    return mediaEntries[handle]?.durationMs ?? -1
}

@_cdecl("furby_media_position_ms") public func mediaPositionMs(_ handle:Int64) -> Int64 {
    mediaLock.lock()
    guard let entry = mediaEntries[handle] else { mediaLock.unlock(); return -1 }
    mediaLock.unlock()
    let seconds = CMTimeGetSeconds(entry.player.currentTime())
    return (seconds.isFinite && seconds >= 0) ? Int64((seconds * 1000.0).rounded()) : 0
}

@_cdecl("furby_media_video_width") public func mediaVideoWidth(_ handle:Int64) -> Int32 {
    mediaLock.lock(); defer { mediaLock.unlock() }
    return mediaEntries[handle]?.videoWidth ?? -1
}

@_cdecl("furby_media_ended") public func mediaEnded(_ handle:Int64) -> Int32 {
    mediaLock.lock(); defer { mediaLock.unlock() }
    guard let entry = mediaEntries[handle] else { return -1 }
    return entry.ended ? 1 : 0
}

@_cdecl("furby_media_play") public func mediaPlay(_ handle:Int64) -> Int32 {
    mediaLock.lock()
    guard let entry = mediaEntries[handle] else { mediaLock.unlock(); return -1 }
    entry.ended = false
    mediaLock.unlock()
    entry.player.play()
    return 0
}

@_cdecl("furby_media_pause") public func mediaPause(_ handle:Int64) -> Int32 {
    mediaLock.lock()
    guard let entry = mediaEntries[handle] else { mediaLock.unlock(); return -1 }
    mediaLock.unlock()
    entry.player.pause()
    return 0
}

@_cdecl("furby_media_seek_ms") public func mediaSeekMs(_ handle:Int64, _ ms:Int64) -> Int32 {
    mediaLock.lock()
    guard let entry = mediaEntries[handle] else { mediaLock.unlock(); return -1 }
    entry.ended = false
    mediaLock.unlock()
    let clamped = max(0, ms)
    entry.player.seek(to: CMTime(value: clamped, timescale: 1000), toleranceBefore: .zero, toleranceAfter: .zero)
    return 0
}

@_cdecl("furby_media_frame_png") public func mediaFramePng(_ handle:Int64, _ output:UnsafePointer<CChar>?) -> Int32 {
    mediaLock.lock()
    guard let entry = mediaEntries[handle], let generator = entry.generator else { mediaLock.unlock(); return -1 }
    let time = entry.player.currentTime()
    mediaLock.unlock()
    let outputURL = URL(fileURLWithPath: text(output))
    guard let cgImage = try? generator.copyCGImage(at: time, actualTime: nil),
          let dest = CGImageDestinationCreateWithURL(outputURL as CFURL, "public.png" as CFString, 1, nil) else { return -2 }
    CGImageDestinationAddImage(dest, cgImage, nil)
    return CGImageDestinationFinalize(dest) ? 0 : -3
}

@_cdecl("furby_media_close") public func mediaClose(_ handle:Int64) {
    mediaLock.lock()
    guard let entry = mediaEntries.removeValue(forKey: handle) else { mediaLock.unlock(); return }
    mediaLock.unlock()
    if let obs = entry.observer { NotificationCenter.default.removeObserver(obs) }
    entry.player.pause()
    entry.player.replaceCurrentItem(with: nil)
}

// MARK: Desktop viewer
//
// One separate window at a time, with a fresh non-persistent WKWebsiteDataStore.
// - The cookie is set host-only, Secure, HttpOnly and SameSite=Strict, and is read back and
//   verified before the single exact viewer URL loads.
// - Compiled content rules allow only https and wss to the exact host and port.
// - Exactly one navigation is allowed: the initial GET of the exact viewer URL in the main frame.
//   Its response must be that exact URL, status 200, text/html and not an attachment. Redirects,
//   reloads and every later navigation are refused.
// - Popups, downloads and media permissions are refused.
// - Trust is the system default. There are no scripts and no message handlers.
// - Closure is reported once per handle, only after the window and the store's data are torn down.
//   Blocking rules stay attached for as long as the web view exists.
import WebKit

private let deskLock = NSLock()
private var deskHandles = Set<Int64>()
private var deskCurrent: DeskViewer?

/// The one acceptable viewer cookie: host-only for exactly `host`, path /, Secure, HttpOnly,
/// SameSite=Strict, session-only, no port list, with exactly `value`.
func deskCookieOK(_ c: HTTPCookie, host: String, value: String) -> Bool {
  c.name == "__Host-desk" && c.value == value && c.domain == host && !c.domain.hasPrefix(".")
    && c.path == "/" && c.isSecure && c.isHTTPOnly && c.sameSitePolicy == .sameSiteStrict
    && c.isSessionOnly && (c.portList ?? []).isEmpty
}

/// Builds the cookie the way a browser parses the gate's Set-Cookie for `url`: host-only.
func deskMakeCookie(url: URL, host: String, value: String) -> HTTPCookie? {
  let made = HTTPCookie.cookies(
    withResponseHeaderFields: ["Set-Cookie": "__Host-desk=\(value); Secure; HttpOnly; SameSite=Strict; Path=/"], for: url)
  guard made.count == 1, deskCookieOK(made[0], host: host, value: value) else { return nil }
  return made[0]
}

private func deskValidHost(_ host: String) -> Bool {
  let labels = host.split(separator: ".", omittingEmptySubsequences: false)
  guard !host.isEmpty, host.count <= 253 else { return false }
  for label in labels {
    guard !label.isEmpty, label.count <= 63, label.first != "-", label.last != "-" else { return false }
    for c in label.unicodeScalars where !(("a"..."z").contains(c) || ("0"..."9").contains(c) || c == "-") { return false }
  }
  return true
}

private final class DeskViewer: NSObject, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate {
  let handle: Int64
  let host: String
  let port: Int32
  let viewerURL: URL
  let callback: @convention(c) (Int64) -> Void
  // Independent owner windows have no task to hand back.
  let doneCallback: (@convention(c) (Int64) -> Void)?
  private var cookieValue: String
  private var doneButton: NSButton?
  private var window: NSWindow?
  private var web: WKWebView?
  private var store: WKWebsiteDataStore?
  private var ruleStore: WKContentRuleListStore?
  private var ruleDirectory: URL?
  private var loaded = false
  private var initialRequested = false
  private var responseAccepted = false
  private var windowClosing = false
  private var tornDown = false
  #if FURBY_DESK_WINDOW_TEST
  /// Test build only: the one exact leaf this viewer trusts, its didFinish callback, and whether
  /// the accepted page finished loading (read under deskLock by the click request).
  fileprivate var testLeaf: Data?
  fileprivate var testLoaded: (@convention(c) (Int64) -> Void)?
  fileprivate var testReady = false
  /// Main thread only: true only while testCloseWindow runs performClose, and the handle whose own
  /// windowWillClose ran during that call (0 if none).
  private var testClosing = false
  private var testCloseAck: Int64 = 0
  #endif

  init(
    handle: Int64, host: String, port: Int32, viewerURL: URL, cookie: String,
    callback: @escaping @convention(c) (Int64) -> Void, done: (@convention(c) (Int64) -> Void)?
  ) {
    self.doneCallback = done
    self.handle = handle
    self.host = host
    self.port = port
    self.viewerURL = viewerURL
    self.cookieValue = cookie
    self.callback = callback
  }

  /// Exact origin patterns: default port has no port in the URL; any other port is required exactly.
  private func rulesJSON() -> String {
    let escaped = host.replacingOccurrences(of: ".", with: "\\\\.")
    let authority = port < 0 ? escaped : "\(escaped):\(port)"
    return """
    [{"trigger":{"url-filter":".*"},"action":{"type":"block"}},\
    {"trigger":{"url-filter":"^https://\(authority)/"},"action":{"type":"ignore-previous-rules"}},\
    {"trigger":{"url-filter":"^wss://\(authority)/"},"action":{"type":"ignore-previous-rules"}}]
    """
  }

  func start() {
    guard !tornDown else { return }
    if doneCallback == nil {
      NotificationCenter.default.addObserver(self, selector: #selector(ownerBackgrounded(_:)),
        name: NSApplication.didResignActiveNotification, object: nil)
    }
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("furby-desk-\(handle)-\(UUID().uuidString)", isDirectory: true)
    guard (try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])) != nil,
      let rules = WKContentRuleListStore(url: dir)
    else { return teardown() }
    ruleDirectory = dir
    ruleStore = rules
    rules.compileContentRuleList(forIdentifier: "desk", encodedContentRuleList: rulesJSON()) { [weak self] list, error in
      DispatchQueue.main.async {
        guard let self = self, !self.tornDown else { return }
        guard let list = list, error == nil else { return self.teardown() }
        self.build(list)
      }
    }
  }

  private func build(_ rules: WKContentRuleList) {
    guard !tornDown else { return }
    let store = WKWebsiteDataStore.nonPersistent()
    self.store = store
    let config = WKWebViewConfiguration()
    config.websiteDataStore = store
    config.userContentController = WKUserContentController()
    config.userContentController.add(rules)
    config.preferences.javaScriptCanOpenWindowsAutomatically = false
    config.mediaTypesRequiringUserActionForPlayback = .all
    let web = WKWebView(frame: NSRect(x: 0, y: 0, width: 1024, height: 640), configuration: config)
    web.navigationDelegate = self
    web.uiDelegate = self
    web.allowsBackForwardNavigationGestures = false
    web.allowsMagnification = true
    self.web = web
    let window = NSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 1024, height: 640),
      styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    window.sharingType = .none
    window.title = "Desktop"
    // Explicit Done only: no key equivalent, so Return or Escape never press it. Closing the
    // window is never Done. It is enabled once the exact viewer page is accepted; presses before
    // the takeover is in control are ignored by the coordinator, never queued.
    let ownerOnly = doneCallback == nil
    let done = NSButton(title: ownerOnly ? "Disconnect" : "Done", target: self, action: #selector(donePressed))
    done.bezelStyle = .rounded
    done.keyEquivalent = ""
    done.isEnabled = false
    done.setAccessibilityLabel(ownerOnly ? "Disconnect desktop" : "Done, hand the desktop back to Furby")
    done.toolTip = ownerOnly ? "Disconnect and keep automation paused" : "Hand the desktop back to Furby"
    self.doneButton = done
    let bar = NSStackView(views: [NSView(), done])
    bar.orientation = .horizontal
    bar.edgeInsets = NSEdgeInsets(top: 8, left: 12, bottom: 8, right: 12)
    let root = NSStackView(views: [web, bar])
    root.orientation = .vertical
    root.spacing = 0
    root.distribution = .fill
    web.setContentHuggingPriority(.defaultLow, for: .vertical)
    bar.setContentHuggingPriority(.required, for: .vertical)
    window.contentView = root
    window.delegate = self
    self.window = window
    guard let cookie = deskMakeCookie(url: viewerURL, host: host, value: cookieValue) else { return teardown() }
    store.httpCookieStore.setCookie(cookie) { [weak self] in
      guard let self = self, !self.tornDown else { return }
      store.httpCookieStore.getAllCookies { [weak self] cookies in
        guard let self = self, !self.tornDown else { return }
        let ok = cookies.count == 1 && deskCookieOK(cookies[0], host: self.host, value: self.cookieValue)
        self.cookieValue = ""
        guard ok else { return self.teardown() }
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        self.loaded = true
        web.load(URLRequest(url: self.viewerURL))
      }
    }
  }

  // Exactly once: the initial GET of the exact viewer URL in the main frame. Everything else,
  // including a reload, a redirect target or any later navigation, is cancelled.
  func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    let initial =
      !tornDown && loaded && !initialRequested && !navigationAction.shouldPerformDownload
      && navigationAction.targetFrame?.isMainFrame == true
      && navigationAction.request.httpMethod == "GET"
      && navigationAction.request.url?.absoluteString == viewerURL.absoluteString
    if initial { initialRequested = true }
    decisionHandler(initial ? .allow : .cancel)
  }

  // Exactly once: the exact URL, 200, text/html, not an attachment. Anything else ends the viewer.
  func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
    let disposition = (navigationResponse.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition") ?? ""
    let ok: Bool = {
      guard !tornDown, initialRequested, !responseAccepted, navigationResponse.isForMainFrame,
        navigationResponse.canShowMIMEType, let r = navigationResponse.response as? HTTPURLResponse
      else { return false }
      return r.url?.absoluteString == viewerURL.absoluteString && r.statusCode == 200
        && r.mimeType == "text/html" && !disposition.lowercased().contains("attachment")
    }()
    if ok {
      responseAccepted = true
      doneButton?.isEnabled = true
    }
    decisionHandler(ok ? .allow : .cancel)
    if !ok { teardown() }
  }

  func webView(_ webView: WKWebView, didReceiveServerRedirectForProvisionalNavigation navigation: WKNavigation!) { teardown() }

  func webView(_ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge, completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
    #if FURBY_DESK_WINDOW_TEST
    // Test build, synthetic fixture only: trust exactly the pinned leaf for 127.0.0.1:port.
    if let leaf = testLeaf {
      let space = challenge.protectionSpace
      guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust, space.host == "127.0.0.1",
        space.port == Int(port), let trust = space.serverTrust, deskTestTrusts(trust, leaf: leaf)
      else { return completionHandler(.cancelAuthenticationChallenge, nil) }
      return completionHandler(.useCredential, URLCredential(trust: trust))
    }
    #endif
    // System trust only. Never accept a credential or an untrusted certificate here.
    if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust {
      completionHandler(.performDefaultHandling, nil)
    } else {
      completionHandler(.cancelAuthenticationChallenge, nil)
    }
  }

  #if FURBY_DESK_WINDOW_TEST
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    guard !tornDown, responseAccepted, testLeaf != nil, let loaded = testLoaded else { return }
    deskLock.lock()
    let first = !testReady
    testReady = true
    deskLock.unlock()
    if first { loaded(handle) }
  }

  /// Test build only: presses the real Done button through its own target/action. No synthetic
  /// OS events, no screen access, nothing injected into the page.
  fileprivate func testClickDone() {
    guard !tornDown, testLeaf != nil, responseAccepted, let button = doneButton, button.isEnabled else { return }
    button.performClick(nil)
  }

  /// Test build only: closes this viewer's real window through NSWindow's own close path (as its
  /// close button does), with no Done. No synthetic OS events, no screen access, no page code.
  /// Main thread only. Returns 1 only if this exact viewer's own windowWillClose ran synchronously
  /// inside this call and tore the viewer down; otherwise 0 (never a false success).
  fileprivate func testCloseWindow() -> Int32 {
    dispatchPrecondition(condition: .onQueue(.main))
    guard !tornDown, testLeaf != nil, testReady, responseAccepted, let window = window, window.isVisible else { return 0 }
    testCloseAck = 0
    testClosing = true
    window.performClose(nil)
    testClosing = false
    let acked = testCloseAck == handle && tornDown
    testCloseAck = 0
    return acked ? 1 : 0
  }
  #endif

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { teardown() }
  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { teardown() }
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { teardown() }

  func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }

  @available(macOS 12.0, *)
  func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
    decisionHandler(.deny)
  }

  func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
    completionHandler(nil)
  }

  /// The person's explicit Done, while the accepted page is shown. Not consumed here: the shared
  /// coordinator acts only when the takeover is in control and ignores early or repeated presses.
  @objc func donePressed() {
    guard !tornDown, responseAccepted else { return }
    if let doneCallback = doneCallback { doneCallback(handle) } else { teardown() }
  }

  @objc private func ownerBackgrounded(_ notification: Notification) { teardown() }

  func windowDidMiniaturize(_ notification: Notification) {
    if doneCallback == nil { teardown() }
  }

  func windowWillClose(_ notification: Notification) {
    #if FURBY_DESK_WINDOW_TEST
    // Acknowledge only a close this viewer's own test call started, for its own live window.
    if testClosing, !tornDown, let closing = notification.object as? NSWindow, closing === window {
      testCloseAck = handle
    }
    #endif
    // The window is already closing: teardown must not close it again.
    windowClosing = true
    teardown()
  }

  /// Tears everything down once, then reports closure for this handle only after the store's data is gone.
  func teardown() {
    guard !tornDown else { return }
    tornDown = true
    NotificationCenter.default.removeObserver(self)
    cookieValue = ""
    if let web = web {
      // Rules stay attached: the page may still run until the view is gone.
      web.stopLoading()
      web.navigationDelegate = nil
      web.uiDelegate = nil
    }
    doneButton?.isEnabled = false
    doneButton?.target = nil
    doneButton = nil
    if let window = window {
      window.delegate = nil
      if !windowClosing {
        window.orderOut(nil)
        window.close()
      }
      window.contentView = nil
    }
    web = nil
    window = nil
    let dir = ruleDirectory
    ruleDirectory = nil
    ruleStore = nil
    let finish = { [handle, callback] in
      if let dir = dir { try? FileManager.default.removeItem(at: dir) }
      deskLock.lock()
      deskHandles.remove(handle)
      if deskCurrent?.handle == handle { deskCurrent = nil }
      deskLock.unlock()
      callback(handle)
    }
    if let store = store {
      store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast) {
        DispatchQueue.main.async { finish() }
      }
      self.store = nil
    } else {
      finish()
    }
  }
}

/// Returns 1 if the window will open for `handle`, 0 if refused before anything was shown.
@_cdecl("furby_desk_open") public func deskOpen(
  _ handle: Int64, _ origin: UnsafePointer<CChar>?, _ host: UnsafePointer<CChar>?, _ port: Int32,
  _ cookie: UnsafePointer<CChar>?, _ callback: (@convention(c) (Int64) -> Void)?,
  _ done: (@convention(c) (Int64) -> Void)?
) -> Int32 {
  guard handle > 0, let origin = origin, let host = host, let cookie = cookie, let callback = callback
  else { return 0 }
  let o = String(cString: origin), h = String(cString: host), c = String(cString: cookie)
  guard deskValidHost(h), port == -1 || (1...65535).contains(port), port != 443,
    o == "https://\(h)" + (port < 0 ? "" : ":\(port)"),
    c.count == 64, c.unicodeScalars.allSatisfy({ ("0"..."9").contains($0) || ("a"..."f").contains($0) }),
    let url = URL(string: o + "/vnc.html?autoconnect=1&resize=scale")
  else { return 0 }
  deskLock.lock()
  guard deskCurrent == nil, !deskHandles.contains(handle) else {
    deskLock.unlock()
    return 0
  }
  let viewer = DeskViewer(handle: handle, host: h, port: port, viewerURL: url, cookie: c, callback: callback, done: done)
  deskCurrent = viewer
  deskHandles.insert(handle)
  deskLock.unlock()
  DispatchQueue.main.async { viewer.start() }
  return 1
}

/// Returns 1 if that window exists and teardown started (its callback follows), 0 if no such window.
@_cdecl("furby_desk_close") public func deskClose(_ handle: Int64) -> Int32 {
  deskLock.lock()
  let viewer = deskCurrent?.handle == handle ? deskCurrent : nil
  let known = deskHandles.contains(handle)
  deskLock.unlock()
  guard known else { return 0 }
  if let viewer = viewer { DispatchQueue.main.async { viewer.teardown() } }
  return 1
}

#if FURBY_DESK_WINDOW_TEST
// MARK: Test-only seams (compiled only with -D FURBY_DESK_WINDOW_TEST; the normal library has none)

/// Pinned trust: SSL server policy for 127.0.0.1 (IP SAN), the leaf as the only anchor, validity
/// dates evaluated, and the presented leaf must be exactly these bytes. No trust store changes.
private func deskTestTrusts(_ trust: SecTrust, leaf: Data) -> Bool {
  guard let cert = SecCertificateCreateWithData(nil, leaf as CFData),
    SecTrustSetPolicies(trust, SecPolicyCreateSSL(true, "127.0.0.1" as CFString)) == errSecSuccess,
    SecTrustSetAnchorCertificates(trust, [cert] as CFArray) == errSecSuccess,
    SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess,
    SecTrustEvaluateWithError(trust, nil),
    let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate], let presented = chain.first
  else { return false }
  return (SecCertificateCopyData(presented) as Data) == leaf
}

/// Test build only: as furby_desk_open, for https://127.0.0.1:20000..58999 with one exact pinned
/// leaf (copied here, used by this viewer only). `loaded` is called once after the accepted page
/// finishes loading. Returns 1 if the window will open, 0 if refused.
@_cdecl("furby_desk_open_test") public func deskOpenTest(
  _ handle: Int64, _ origin: UnsafePointer<CChar>?, _ host: UnsafePointer<CChar>?, _ port: Int32,
  _ cookie: UnsafePointer<CChar>?, _ certDer: UnsafePointer<UInt8>?, _ certLen: Int32,
  _ callback: (@convention(c) (Int64) -> Void)?, _ done: (@convention(c) (Int64) -> Void)?,
  _ loaded: (@convention(c) (Int64) -> Void)?
) -> Int32 {
  guard handle > 0, let origin = origin, let host = host, let cookie = cookie, let certDer = certDer,
    (64...16384).contains(certLen), let callback = callback, let done = done, let loaded = loaded
  else { return 0 }
  let o = String(cString: origin), h = String(cString: host), c = String(cString: cookie)
  let leaf = Data(bytes: certDer, count: Int(certLen))
  guard h == "127.0.0.1", (20000...58999).contains(port), o == "https://127.0.0.1:\(port)",
    c.count == 64, c.unicodeScalars.allSatisfy({ ("0"..."9").contains($0) || ("a"..."f").contains($0) }),
    SecCertificateCreateWithData(nil, leaf as CFData) != nil,
    let url = URL(string: o + "/vnc.html?autoconnect=1&resize=scale")
  else { return 0 }
  deskLock.lock()
  guard deskCurrent == nil, !deskHandles.contains(handle) else {
    deskLock.unlock()
    return 0
  }
  let viewer = DeskViewer(handle: handle, host: h, port: port, viewerURL: url, cookie: c, callback: callback, done: done)
  viewer.testLeaf = leaf
  viewer.testLoaded = loaded
  deskCurrent = viewer
  deskHandles.insert(handle)
  deskLock.unlock()
  DispatchQueue.main.async { viewer.start() }
  return 1
}

/// Test build only: schedules a press of that viewer's real Done button. Returns 1 only for the
/// current test viewer after its page response was accepted and finished loading; otherwise 0.
@_cdecl("furby_desk_click_done_test") public func deskClickDoneTest(_ handle: Int64) -> Int32 {
  deskLock.lock()
  let viewer = deskCurrent?.handle == handle ? deskCurrent : nil
  let ready = viewer?.testLeaf != nil && viewer?.testReady == true
  deskLock.unlock()
  guard ready, let viewer = viewer else { return 0 }
  DispatchQueue.main.async { viewer.testClickDone() }
  return 1
}

/// Test build only: synchronously performs the user-style close of that viewer's window, without
/// Done. Returns 1 only for the current test viewer with exactly this handle, after its page was
/// accepted and finished loading, and only when its own windowWillClose acknowledged this close.
/// Never callable from the main thread (it waits on it).
@_cdecl("furby_desk_window_close_test") public func deskWindowCloseTest(_ handle: Int64) -> Int32 {
  guard handle > 0, !Thread.isMainThread else { return 0 }
  deskLock.lock()
  let viewer = deskCurrent?.handle == handle ? deskCurrent : nil
  let ready = viewer?.testLeaf != nil && viewer?.testReady == true
  deskLock.unlock()
  guard ready, let viewer = viewer else { return 0 }
  return DispatchQueue.main.sync { () -> Int32 in
    deskLock.lock()
    let current = deskCurrent === viewer && viewer.handle == handle
    deskLock.unlock()
    return current ? viewer.testCloseWindow() : 0
  }
}
#endif

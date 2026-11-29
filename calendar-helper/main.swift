// StatusHubCalendar — reads macOS Calendar (EventKit) for calendars whose name contains
// --calendar-contains, and writes the next 24 h of events as JSON for status-hub.
// Read-only: it never creates or changes events.
import EventKit
import Foundation

let args = CommandLine.arguments
func arg(_ name: String) -> String? {
    guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
    return args[i + 1]
}
let match = arg("--calendar-contains") ?? ""
let source = arg("--source") ?? "mac"
let outPath = arg("--out") ?? (NSHomeDirectory() + "/.status-hub/calendar-mac.json")
let iso = ISO8601DateFormatter()

func write(_ obj: [String: Any]) {
    let data = try! JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys])
    let tmp = outPath + ".tmp"
    FileManager.default.createFile(atPath: tmp, contents: data)
    _ = try? FileManager.default.replaceItemAt(URL(fileURLWithPath: outPath), withItemAt: URL(fileURLWithPath: tmp))
}

let store = EKEventStore()
var done = false
var granted = false
if #available(macOS 14.0, *) {
    store.requestFullAccessToEvents { ok, _ in granted = ok; done = true }
} else {
    store.requestAccess(to: .event) { ok, _ in granted = ok; done = true }
}
while !done { RunLoop.main.run(until: Date().addingTimeInterval(0.1)) }

guard granted else {
    write(["generatedAt": iso.string(from: Date()), "source": source, "access": "denied", "events": []])
    print("calendar access denied")
    exit(1)
}

let calendars = store.calendars(for: .event).filter { match.isEmpty || $0.title.contains(match) }
let now = Date()
let pred = store.predicateForEvents(withStart: now.addingTimeInterval(-12 * 3600), end: now.addingTimeInterval(24 * 3600), calendars: calendars)

func selfStatus(_ e: EKEvent) -> String {
    if let me = e.attendees?.first(where: { $0.isCurrentUser }) {
        switch me.participantStatus {
        case .accepted: return "accepted"
        case .tentative: return "tentative"
        case .declined: return "declined"
        case .pending: return "needs-action"
        default: return "unknown"
        }
    }
    if e.organizer?.isCurrentUser == true { return "accepted" }
    return (e.attendees?.isEmpty ?? true) ? "none" : "not-invited"
}

let events: [[String: Any]] = calendars.isEmpty ? [] : store.events(matching: pred).map { e in
    [
        "key": "\(source):\(e.calendarItemExternalIdentifier ?? e.eventIdentifier ?? "?"):\(Int(e.startDate.timeIntervalSince1970 * 1000))",
        "title": e.title ?? "(no title)",
        "start": iso.string(from: e.startDate),
        "end": iso.string(from: e.endDate),
        "allDay": e.isAllDay,
        "free": e.availability == .free,
        "cancelled": e.status == .canceled,
        "selfStatus": selfStatus(e),
        "attendees": e.attendees?.count ?? 0,
    ]
}

write([
    "generatedAt": iso.string(from: Date()),
    "source": source,
    "access": "granted",
    "calendars": calendars.map { $0.title },
    "events": events,
])
print("wrote \(events.count) events from \(calendars.count) calendar(s)")

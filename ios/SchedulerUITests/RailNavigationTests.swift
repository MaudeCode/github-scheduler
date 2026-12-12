import XCTest
import UIKit

final class RailNavigationTests: XCTestCase {
    @MainActor
    func testToolbarKeepsUnchangedControlsWhenAnotherActionChanges() throws {
        let page = UIViewController()
        let filter = Destination(path: "filter", name: "Filter", symbol: "line.3.horizontal.decrease", badge: 1)
        let add = Destination(path: "add", name: "Add", symbol: "plus", badge: nil)
        page.updateTools([filter, add], back: true) { _, _ in }
        let back = try XCTUnwrap(page.navigationItem.leftBarButtonItem)
        let original = try XCTUnwrap(page.toolbarItems?.first)
        page.updateTools([filter], back: true) { _, _ in }
        XCTAssertTrue(page.navigationItem.leftBarButtonItem === back)
        XCTAssertTrue(page.toolbarItems?.first === original)
        XCTAssertEqual(page.toolbarItems?.count, 1)
        page.updateTools([], back: false) { _, _ in }
        XCTAssertNil(page.navigationItem.leftBarButtonItem)
        XCTAssertTrue(page.toolbarItems?.isEmpty ?? true)
    }

    @MainActor
    func testReviewBadgesKeepTheSelectedController() throws {
        let rail = UITabBarController()
        let schedules = Destination(path: "/", name: "Schedules", symbol: "calendar", badge: nil)
        func history(_ count: Int) -> Destination {
            Destination(path: "/history", name: "History", symbol: "clock", badge: count)
        }
        var tabs = [schedules, history(0)]
        rail.updateDestinations(tabs, previous: nil) { _ in UIViewController() }
        rail.selectedIndex = 1
        let selected = try XCTUnwrap(rail.selectedViewController)
        for count in [2, 1, 0] {
            let next = [schedules, history(count)]
            rail.updateDestinations(next, previous: tabs) { _ in UIViewController() }
            XCTAssertTrue(rail.selectedViewController === selected, "A count change replaced the selected controller")
            XCTAssertEqual(selected.tabBarItem.badgeValue, count > 0 ? String(count) : nil)
            tabs = next
        }
        rail.updateDestinations([schedules], previous: tabs) { _ in UIViewController() }
        XCTAssertEqual(rail.viewControllers?.count, 1)
    }

    @MainActor
    private func fixture(_ action: String) async throws {
        let origin = try XCTUnwrap(ProcessInfo.processInfo.environment["SCHEDULER_FIXTURE"])
        let url = try XCTUnwrap(URL(string: origin + "/fixture/" + action))
        XCTAssertEqual(url.host, "localhost")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        let (_, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 204)
    }

    @MainActor
    private func signIn(retry: Bool) async throws -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.terminate()
        try await fixture(retry ? "retry" : "background")
        app.launch()
        if retry {
            let button = app.buttons["Retry connection"].firstMatch
            XCTAssertTrue(button.waitForExistence(timeout: 30))
            button.tap()
        }
        let signIn = app.webViews.links["Sign in with Pocket ID"]
        XCTAssertTrue(signIn.waitForExistence(timeout: 30))
        signIn.tap()
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let rail = app.buttons["Schedules"]
        let consent = system.alerts.buttons["Continue"]
        let localConsent = app.alerts.buttons["Continue"]
        let ready = expectation(for: NSPredicate { _, _ in consent.exists || localConsent.exists || rail.exists }, evaluatedWith: nil)
        await fulfillment(of: [ready], timeout: 30)
        if consent.exists { consent.tap() }
        else if localConsent.exists { localConsent.tap() }
        XCTAssertTrue(rail.waitForExistence(timeout: 30))
        XCTAssertTrue(rail.isSelected)
        return app
    }

    @MainActor
    func testBackgroundReturnRefreshesTheSelectedSchedule() async throws {
        let app = try await signIn(retry: false)
        let nightly = app.webViews.links.matching(NSPredicate(format: "label CONTAINS %@", "API nightly")).firstMatch
        XCTAssertTrue(nightly.waitForExistence(timeout: 10))
        nightly.tap()
        let back = app.buttons["Back"].firstMatch
        XCTAssertTrue(back.waitForExistence(timeout: 10))
        XCTAssertTrue(app.webViews.links["All history"].waitForExistence(timeout: 10))
        // Home can leave Scheduler visible on Duo. Switch apps and verify the actual lifecycle state.
        XCUIApplication(bundleIdentifier: "com.apple.Preferences").activate()
        let background = expectation(for: NSPredicate { _, _ in
            let state = app.state
            return state == .runningBackground || state == .runningBackgroundSuspended
        }, evaluatedWith: nil)
        await fulfillment(of: [background], timeout: 10)
        try await fixture("resume")
        app.activate()
        XCTAssertTrue(app.webViews.staticTexts["Resumed nightly"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["Schedules"].isSelected)
        XCTAssertTrue(app.webViews.links["All history"].exists)
        back.tap()
        let updated = app.webViews.links.matching(NSPredicate(format: "label CONTAINS %@", "Resumed nightly")).firstMatch
        XCTAssertTrue(updated.waitForExistence(timeout: 10))
        XCTAssertFalse(nightly.exists)
    }

    @MainActor
    func testRetryAndSystemSignInReturnToTheSchedulingTools() async throws {
        let app = try await signIn(retry: true)
        let rail = app.buttons["Schedules"]
        let filter = app.buttons["Filter schedules"].firstMatch
        filter.tap()
        let state = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "State")).firstMatch
        XCTAssertTrue(state.waitForExistence(timeout: 30))
        state.tap()
        app.buttons["Paused"].firstMatch.tap()
        app.buttons["Done"].firstMatch.tap()
        let paused = app.webViews.links.matching(NSPredicate(format: "label CONTAINS %@", "Site link check")).firstMatch
        XCTAssertTrue(paused.waitForExistence(timeout: 30))
        XCTAssertFalse(app.webViews.links.matching(NSPredicate(format: "label CONTAINS %@", "API nightly")).firstMatch.exists)
        paused.tap()
        let back = app.buttons["Back"].firstMatch
        XCTAssertTrue(back.waitForExistence(timeout: 30))
        back.tap()
        XCTAssertTrue(paused.waitForExistence(timeout: 30))
        XCTAssertTrue(rail.isSelected)
        let updated = app.webViews.links.matching(NSPredicate(format: "label CONTAINS %@", "Updated link check")).firstMatch
        XCTAssertFalse(updated.exists)
        try await fixture("pull")
        app.webViews.firstMatch.swipeDown()
        XCTAssertTrue(updated.waitForExistence(timeout: 10))
        XCTAssertFalse(paused.exists)
        XCTAssertFalse(app.webViews.links.matching(NSPredicate(format: "label CONTAINS %@", "API nightly")).firstMatch.exists)
    }
}

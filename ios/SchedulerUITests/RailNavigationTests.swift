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
    func testRetryAndSystemSignInReturnToTheSchedulingTools() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launch()
        let retry = app.buttons["Retry connection"].firstMatch
        XCTAssertTrue(retry.waitForExistence(timeout: 30))
        retry.tap()
        let signIn = app.webViews.links["Sign in with Pocket ID"]
        XCTAssertTrue(signIn.waitForExistence(timeout: 30))
        signIn.tap()
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let rail = app.buttons["Schedules"]
        let consent = system.alerts.buttons["Continue"]
        let localConsent = app.alerts.buttons["Continue"]
        expectation(for: NSPredicate { _, _ in consent.exists || localConsent.exists || rail.exists }, evaluatedWith: nil)
        waitForExpectations(timeout: 30)
        if consent.exists { consent.tap() }
        else if localConsent.exists { localConsent.tap() }
        XCTAssertTrue(rail.waitForExistence(timeout: 30))
        XCTAssertTrue(rail.isSelected)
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
        app.webViews.firstMatch.swipeDown()
        XCTAssertTrue(updated.waitForExistence(timeout: 10))
        XCTAssertFalse(paused.exists)
        XCTAssertFalse(app.webViews.links.matching(NSPredicate(format: "label CONTAINS %@", "API nightly")).firstMatch.exists)
    }
}

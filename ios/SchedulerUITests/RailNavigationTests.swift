import XCTest

final class RailNavigationTests: XCTestCase {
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
    }
}

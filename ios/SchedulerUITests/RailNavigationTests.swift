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
        let add = app.buttons["New schedule"].firstMatch
        XCTAssertTrue(add.isHittable)
        add.tap()
        XCTAssertTrue(app.webViews.buttons["Save schedule"].firstMatch.waitForExistence(timeout: 30))
        let back = app.buttons["Back"].firstMatch
        XCTAssertTrue(back.waitForExistence(timeout: 30))
        back.tap()
        XCTAssertTrue(add.waitForExistence(timeout: 30))
        XCTAssertTrue(rail.isSelected)
    }
}

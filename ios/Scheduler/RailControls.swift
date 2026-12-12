import UIKit

struct Destination: Decodable, Equatable {
    let path: String
    let name: String
    let symbol: String?
    let badge: Int?
}

extension UITabBarController {
    func updateDestinations(_ tabsToShow: [Destination], previous: [Destination]?, makePage: (Destination) -> UIViewController) {
        // A badge changes the existing item. Only the ordered destinations own page identity.
        let samePages = previous?.elementsEqual(tabsToShow) {
            $0.path == $1.path && $0.name == $1.name && $0.symbol == $1.symbol
        }
        if samePages != true {
            setViewControllers(tabsToShow.map(makePage), animated: false)
            setTabBarHidden(false, animated: false)
        }
        for (tab, controller) in zip(tabsToShow, viewControllers ?? []) {
            controller.tabBarItem.badgeValue = tab.badge.flatMap { $0 > 0 ? String($0) : nil }
        }
    }
}

extension UIViewController {
    func updateTools(_ actions: [Destination], back: Bool, perform: @escaping (String, String) -> Void) {
        if back && navigationItem.leftBarButtonItem == nil {
            let item = UIBarButtonItem(image: UIImage(systemName: "chevron.backward"), primaryAction: UIAction(title: "Back") { _ in
                perform("back", "")
            })
            item.accessibilityLabel = "Back"
            navigationItem.leftBarButtonItem = item
        } else if !back {
            navigationItem.leftBarButtonItem = nil
        }
        let previous = toolbarItems ?? []
        let items = actions.map { action in
            let image = UIImage(systemName: action.symbol ?? "circle")
            let item: UIBarButtonItem
            if let kept = previous.first(where: { $0.accessibilityIdentifier == action.path && $0.accessibilityLabel == action.name }) {
                item = kept
            } else {
                item = UIBarButtonItem(image: image, primaryAction: UIAction(title: action.name) { _ in
                    perform("openAction", action.path)
                })
                item.accessibilityIdentifier = action.path
                item.accessibilityLabel = action.name
            }
            if item.image != image { item.image = image }
            if let count = action.badge, count > 0 { item.badge = .count(count) }
            else { item.badge = nil }
            return item
        }
        if !previous.elementsEqual(items, by: { $0 === $1 }) { setToolbarItems(items, animated: false) }
    }
}

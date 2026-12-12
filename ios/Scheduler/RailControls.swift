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

// Loaded in the head, not as a module, so it is listening before a page first renders.
// Two things every page needs before it first renders: page transitions that survive a fold, and the sidebar's state.
// A resize or fold while one page cross-fades into the next aborts the animation, not the navigation; that is not an error.
for (const type of ["pageswap", "pagereveal"]) {
  addEventListener(type, (event) => {
    const { viewTransition } = /** @type {any} */ (event);
    viewTransition?.ready.catch(() => {});
    viewTransition?.finished.catch(() => {});
  });
}

// The sidebar open or folded to a rail: what this browser last chose, else a rail where the window is no wider than a
// foldable's inner display. Set here, before the body exists, so a page never paints the other way first.
const sideChoice = () => {
  try {
    return localStorage.getItem("side");
  } catch {
    return null;
  }
};
const placeSide = () => (document.documentElement.dataset.side = sideChoice() ?? (innerWidth <= 1100 ? "rail" : "full"));
placeSide();
addEventListener("resize", placeSide);
addEventListener("DOMContentLoaded", () => {
  const toggle = document.getElementById("side-toggle");
  if (!toggle) return;
  // The button names what pressing it does, and draws it.
  const name = () => {
    const rail = document.documentElement.dataset.side === "rail";
    toggle.title = rail ? "Expand sidebar" : "Collapse sidebar";
    toggle.setAttribute("aria-label", toggle.title);
    toggle.setAttribute("aria-expanded", String(!rail));
  };
  name();
  addEventListener("resize", name);
  toggle.addEventListener("click", () => {
    try {
      localStorage.setItem("side", document.documentElement.dataset.side === "rail" ? "full" : "rail");
    } catch {}
    placeSide();
    name();
  });
});

// A fresh sign-in starts with fresh tab positions in the native shell.
addEventListener("DOMContentLoaded", () => {
  if (document.body.classList.contains("login-page")) {
    sessionStorage.removeItem("scheduler.duo.tabs");
    sessionStorage.removeItem("scheduler.duo.related");
  }
});

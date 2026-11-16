// Loaded in the head, not as a module, so it is listening before a page first renders.
// A resize or fold while one page cross-fades into the next aborts the animation, not the navigation; that is not an error.
for (const type of ["pageswap", "pagereveal"]) {
  addEventListener(type, (event) => {
    const { viewTransition } = /** @type {any} */ (event);
    viewTransition?.ready.catch(() => {});
    viewTransition?.finished.catch(() => {});
  });
}

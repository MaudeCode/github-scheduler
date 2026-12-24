import { expect, test } from "bun:test";
import { groupRepositories } from "../public/lib/format.js";
import { harness } from "./harness";

test("groupRepositories sorts owners and repositories case-insensitively, merges owners differing only in case, and keeps full names", () => {
  expect(groupRepositories(["zeta/one", "Acme/web", "beta/Zed", "acme/API", "beta/alpha"])).toEqual([
    { owner: "Acme", repositories: ["acme/API", "Acme/web"] },
    { owner: "beta", repositories: ["beta/alpha", "beta/Zed"] },
    { owner: "zeta", repositories: ["zeta/one"] },
  ]);
});

test("the schedule editor submits repository only: the organization picker has no name", async () => {
  const h = await harness();
  try {
    const { text } = await h.call("GET", "/");
    expect(text).toMatch(/<select (?![^>]*name=)[^>]*id="f-org"/);
    expect(text).toMatch(/<select [^>]*id="f-repository"[^>]*name="repository"/);
  } finally {
    await h.cleanup();
  }
});

import { CI_WORKFLOW } from "./github";
import type { Change } from "./store";
import { parseVersion } from "./validation";

/** What Pipeline reads of a delivery. GitHub's own shapes, none of them relied on. */
export type Delivery = {
  repository?: { full_name?: unknown; default_branch?: unknown };
  workflow_run?: { id?: unknown; path?: unknown; event?: unknown; head_branch?: unknown; head_sha?: unknown };
  workflow_job?: { run_id?: unknown };
  /** What was pushed (`refs/heads/main`, `refs/tags/v1.0.0`), or the name of what was created or deleted, which `ref_type` says the kind of. */
  ref?: unknown;
  ref_type?: unknown;
} | null;

/** What a saved release view says it was made from. One saved before views named their release `workflow` lacks it. */
export type SavedRelease = {
  mode: "tag" | "dispatch";
  workflow?: string | null;
  defaultBranch: string;
  head: { sha: string };
  public: { workflow: string } | null;
  /** One saved before views said what CI keeps from production lacks `promoteBlocked`. */
  deployment: (Record<"staging" | "production", { workflow: string | null }> & { promoteBlocked?: object | null }) | null;
};

/** Whether a run can change a release view. One that does not say enough to tell can. */
function changesRelease(run: NonNullable<Delivery>["workflow_run"], view: SavedRelease): boolean {
  const { path, event, head_branch: branch, head_sha: sha } = run ?? {};
  if (typeof path !== "string" || typeof event !== "string" || view.workflow === undefined) return true;
  const files = [view.workflow, view.public?.workflow, view.deployment?.staging.workflow, view.deployment?.production.workflow, view.deployment?.promoteBlocked && CI_WORKFLOW];
  // GitHub may add the ref the file is from, as in `.github/workflows/release.yml@refs/heads/main`.
  if (files.some((file) => file && `${path}@`.startsWith(`.github/workflows/${file}@`))) return true;
  if (event !== "push") return false;
  if (typeof branch !== "string") return true;
  // A push nothing else told of: the commits to release are no longer those saved.
  if (branch === view.defaultBranch) return sha !== view.head.sha;
  // A pushed tag is named here as a branch is. Whatever it starts is part of a release made by tag.
  return view.mode === "tag" && branch.startsWith("v");
}

/** Whether a ref pushed, created or deleted can change a release view: the default branch by a push, or a version's tag. One that is not named can. */
function movesRelease(event: string, payload: Delivery, view: SavedRelease): boolean {
  const ref = payload?.ref;
  if (typeof ref !== "string") return true;
  if (event === "push" ? ref.startsWith("refs/tags/") : payload?.ref_type === "tag") return parseVersion(ref.replace("refs/tags/", "")) !== null;
  // A default branch chosen since the view was saved is named by the delivery alone.
  return event === "push" && [view.defaultBranch, payload?.repository?.default_branch].some((branch) => ref === `refs/heads/${branch}`);
}

/**
 * What a delivery makes out of date: a repository's list of `runs`, one `run`'s jobs, its `release` view, or the list of
 * `installed` repositories. GitHub sends the events about that one to every App, subscribed or not, naming no `repository`.
 * `release` is the saved view, null without one. A push, or a branch or tag created or deleted, is about the release view
 * alone: the runs it starts have deliveries of their own. Any other event may have changed anything.
 */
export function madeStale(event: string, repository: string | null, payload: Delivery, release: SavedRelease | null): Change[] {
  if (event === "installation" || event === "installation_repositories") return [{ resource: "installed" }];
  if (!repository) return [];
  const about = (resource: string, id?: unknown): Change => ({ resource, repository, ...(Number.isSafeInteger(id) && { id: id as number }) });
  if (event === "push" || event === "create" || event === "delete") return !release || movesRelease(event, payload, release) ? [about("release")] : [];
  const job = event === "workflow_job";
  const run = event === "workflow_run" ? payload?.workflow_run : undefined;
  return [
    job ? about("run", payload?.workflow_job?.run_id) : about("runs", run?.id),
    ...(!release || (!job && changesRelease(run, release)) ? [about("release")] : []),
  ];
}

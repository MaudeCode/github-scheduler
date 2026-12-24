import { createMcpHandler, fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import type { Logger } from "./log";
import { PATCH_AFTER_MAX_DAYS } from "./validation";

type Args = Record<string, unknown>;

const INSTRUCTIONS =
  "Manages cron schedules that dispatch GitHub Actions workflows. To add a schedule: call list_repositories, then list_workflows and list_refs for the repository, then preview_cron to check the timing, then create_schedule. To follow workflow runs, including ones the scheduler did not start: list_runs, then get_run for its jobs and steps, and get_job_log for a finished job. To cut a release: get_release, then cut_release with a tag and the SHA of the commit to release (the head it returned, or in dispatch mode any commit since the latest release), then get_release again to follow its runs. A release puts its repository on the operator's Releases page; to set a repository up for releases before its first, or to give it an automatic patch release, call add_release_repository, and list_release_repositories shows the page's list. A repository with mode \"tag\" is released by creating the tag; one with mode \"dispatch\" by starting its release workflow, which creates the tag when it succeeds, and a failed attempt's version can be cut again. When get_release returns public, the repository can make a shipped version's TestFlight build public: call make_release_public with that version's tag, then get_release to follow the run. When get_release returns deployment, the repository deploys commits to staging and promotes them to production, apart from its releases: call deploy_staging, then promote_release once canPromote is true, and get_release to follow either. A refused call returns the API's JSON error, which names any permission this token lacks; the operator grants permissions.";

const ID = { type: "integer", minimum: 1 };
const REPOSITORY = { type: "string", description: "owner/repo, as list_repositories returns it" };
const CRON = { type: "string", description: "Five-field cron expression" };
const TIMEZONE = { type: "string", description: "IANA time zone, such as Europe/Berlin" };
const SCHEDULE = {
  name: { type: "string" },
  repository: REPOSITORY,
  workflow: { type: "string", description: "The value of a workflow from list_workflows" },
  ref: { type: "string", description: "Branch or tag from list_refs" },
  cron: CRON,
  timezone: TIMEZONE,
  inputs: { type: "object", description: "workflow_dispatch inputs", additionalProperties: { type: ["string", "number", "boolean"] } },
};
const SCHEDULE_REQUIRED = ["name", "repository", "workflow", "ref", "cron", "timezone"];

type Tool = {
  /** The API route. `:id` comes from the `id` argument; the rest are the query of a GET and otherwise the JSON body. */
  route: string;
  description: string;
  properties?: Record<string, object>;
  required?: string[];
  readOnly?: boolean;
  destructive?: boolean;
  view?(body: Args): unknown;
};

const releaseTarget = {
  properties: {
    repository: REPOSITORY,
    tag: { type: "string", description: "The version tag, such as v1.2.3" },
    sha: { type: "string", description: "Full commit SHA from get_release" },
  },
  required: ["repository", "tag", "sha"],
};
const byId = { properties: { id: ID }, required: ["id"] };
const repositoryOnly = { properties: { repository: REPOSITORY }, required: ["repository"], readOnly: true };
const inRepository = { properties: { id: ID, repository: REPOSITORY }, required: ["id", "repository"], readOnly: true };

const TOOLS: Record<string, Tool> = {
  list_repositories: {
    route: "GET /api/meta",
    description: "Repositories this token can schedule.",
    readOnly: true,
    view: ({ repositories, repositoriesError }) => ({ repositories, repositoriesError }),
  },
  list_workflows: { route: "GET /api/workflows", description: "Workflows in a repository. Needs the create or edit permission.", ...repositoryOnly },
  list_refs: { route: "GET /api/refs", description: "Branches and tags in a repository. Needs the create or edit permission.", ...repositoryOnly },
  preview_cron: {
    route: "GET /api/cron-preview",
    description: "The next three runs of a cron expression in a time zone.",
    properties: { cron: CRON, timezone: TIMEZONE },
    required: ["cron", "timezone"],
    readOnly: true,
  },
  list_schedules: { route: "GET /api/schedules", description: "Schedules with next run, state and last occurrence.", readOnly: true },
  get_schedule: { route: "GET /api/schedules/:id", description: "One schedule and its last 50 occurrences.", ...byId, readOnly: true },
  create_schedule: {
    route: "POST /api/schedules",
    description: "Create a schedule. With an API token this is safe to retry: the token's name finds a schedule from an earlier try, and different fields under that name are refused. The operator token creates another schedule on every call, so check list_schedules before retrying with it.",
    properties: SCHEDULE,
    required: SCHEDULE_REQUIRED,
  },
  update_schedule: {
    route: "PUT /api/schedules/:id",
    description: "Replace a schedule's fields. Inputs left out are cleared.",
    properties: { id: ID, ...SCHEDULE },
    required: ["id", ...SCHEDULE_REQUIRED],
  },
  pause_schedule: { route: "POST /api/schedules/:id/pause", description: "Stop a schedule dispatching.", ...byId },
  resume_schedule: { route: "POST /api/schedules/:id/resume", description: "Resume a paused schedule from its next future run.", ...byId },
  trigger_schedule: { route: "POST /api/schedules/:id/trigger", description: "Dispatch a schedule now. Works on a paused schedule.", ...byId },
  delete_schedule: { route: "DELETE /api/schedules/:id", description: "Delete a schedule and its history.", ...byId, destructive: true },
  list_occurrences: {
    route: "GET /api/occurrences",
    description: "Dispatch history, newest first.",
    properties: {
      scheduleId: ID,
      repository: REPOSITORY,
      outcome: { type: "string", enum: ["attention", "pending", "ok"], description: "attention: rejected, missed, unknown or the workflow failed; pending: still going; ok: went fine" },
      limit: { type: "integer", minimum: 1, maximum: 500, description: "Defaults to 100" },
    },
    readOnly: true,
  },
  reconcile_attempt: { route: "POST /api/attempts/:id/reconcile", description: "Look for the run of an unknown or unlinked accepted attempt.", ...byId },
  resolve_attempt: {
    route: "POST /api/attempts/:id/resolve",
    description: "Settle an unknown attempt: not_dispatched records that no run exists, dispatched links the run with this runId.",
    properties: { id: ID, outcome: { type: "string", enum: ["not_dispatched", "dispatched"] }, runId: ID },
    required: ["id", "outcome"],
  },
  list_runs: {
    route: "GET /api/runs",
    description: "Recent workflow runs, newest first: of one repository (every workflow and event unless filtered), or with no repository the newest across every repository this token can reach, where the filters do not apply. Needs the runs permission.",
    properties: {
      repository: REPOSITORY,
      workflow: { type: "string", description: "Only this workflow: its file name or ID" },
      branch: { type: "string", description: "Only runs on this branch or tag" },
      event: { type: "string", description: "Only runs started by this event, such as push or workflow_dispatch" },
      limit: { type: "integer", minimum: 1, maximum: 100, description: "Defaults to 30" },
    },
    readOnly: true,
  },
  get_run: { route: "GET /api/runs/:id", description: "One workflow run with its jobs and their steps. Needs the runs permission.", ...inRepository },
  get_release: {
    route: "GET /api/releases",
    description: "The default branch's head, the latest vX.Y.Z release tag, how many commits are unreleased, suggested next tags, and the latest release's runs. mode says how the repository releases: \"tag\" (the tag starts its workflow) or \"dispatch\" (its release workflow is started and tags last). For dispatch, attempt is the newest release run for a later version that is running or failed ({tag, state, run}), or null. rebuild.available indicates whether to offer a new TestFlight build of rebuild.tag at head.sha. public is null unless the repository has a TestFlight Public workflow (testflight-public.yml taking tag); then it is {workflow, runs}, where runs holds the latest release's newest TestFlight Public run as {tag, state, run}, state being queued, running, succeeded or failed, and is empty when no matching submission run was found. Success describes the workflow, not Apple approval. deployment is null unless the repository has a staging or promotion workflow (deploy-staging.yml or promote-production.yml taking sha); then it is {staging, production, aheadOfProduction, canPromote, promoteBlocked}, where staging and production are each {workflow, deployedSha, latestRun, badge}: deployedSha is the commit that runs there, null when none was found, and latestRun its newest deployment run. canPromote is true when staging runs another commit than production, CI passed on it and no promotion is queued or running. promoteBlocked is {ci, reason} when only CI stands in the way, ci being running, failed or missing, else null. Needs the release permission.",
    ...repositoryOnly,
  },
  cut_release: {
    route: "POST /api/releases",
    description: "Release a commit of the default branch. In tag mode this creates the tag at the head, which starts the tag-triggered release workflow, and sha must be the head from get_release. In dispatch mode it starts the release workflow with tag and sha, and the workflow creates the tag when it succeeds; sha is the head or any commit since the latest release, and the release stays on it whatever is merged afterwards. tag is a version after the latest. Safe to retry: while a version's run is going, cutting it again returns that run; after it failed, cutting it again starts a new run. Needs the release permission.",
    ...releaseTarget,
  },
  rebuild_release: {
    route: "POST /api/releases/rebuild",
    description: "Publish another TestFlight build without moving the tag. Only when get_release shows rebuild.available, use rebuild.tag and head.sha. Requires release permission. Public distribution is separate.",
    ...releaseTarget,
  },
  make_release_public: {
    route: "POST /api/releases/public",
    description: "Submit a shipped TestFlight build for external review by starting the repository's TestFlight Public workflow with its tag, on the default branch. tag must be an existing vX.Y.Z release tag, and the repository must be on the Releases page with public set in get_release. Safe to retry: while that version's run is queued or running, it is returned and nothing starts; after it finished, calling again starts a new run. The run's result is GitHub's, not Apple's review verdict. Needs the release permission.",
    properties: {
      repository: REPOSITORY,
      tag: { type: "string", description: "The shipped version to make public, such as v1.2.3" },
    },
    required: ["repository", "tag"],
  },
  deploy_staging: {
    route: "POST /api/releases/staging",
    description: "Deploy a commit of the default branch to staging by starting the repository's Deploy Staging workflow. Only when get_release shows deployment.staging.workflow. Safe to retry: while that commit's deployment is queued or running, it is returned and nothing starts. Needs the release permission.",
    properties: { repository: REPOSITORY, sha: { type: "string", description: "Full commit SHA on the default branch; its head when left out" } },
    required: ["repository"],
  },
  promote_release: {
    route: "POST /api/releases/promote",
    description: "Deploy to production a commit that staging has deployed, by starting the repository's Promote Production workflow. Only when get_release shows deployment.production.workflow. Refused with 409 when staging has not deployed the commit, when CI has no successful run for it on the default branch (the error says whether it is running, failed or never ran), or while any promotion is queued or running, whose run the answer names; a repeated call therefore never promotes twice at once. Needs the release permission.",
    properties: { repository: REPOSITORY, sha: { type: "string", description: "Full commit SHA that staging has deployed; deployment.staging.deployedSha when left out" } },
    required: ["repository"],
  },
  list_release_repositories: {
    route: "GET /api/release-repositories",
    description: "The repositories on the Releases page that this token can reach. Needs the release permission.",
    readOnly: true,
  },
  add_release_repository: {
    route: "POST /api/release-repositories",
    description: "Put a repository on the Releases page, and optionally set its automatic patch release: how many days it may go without a release before Pipeline cuts the next patch from the head of its default branch (null for off; left out, the setting stays as it is). get_release returns it as patch. Safe to retry. Needs the release permission.",
    properties: {
      repository: REPOSITORY,
      patchAfterDays: { type: ["integer", "null"], minimum: 1, maximum: PATCH_AFTER_MAX_DAYS, description: "Whole days, such as 80 for a TestFlight build, which lasts 90; null turns it off" },
    },
    required: ["repository"],
  },
  get_job_log: { route: "GET /api/jobs/:id/log", description: "A finished job's log as text, at most its last 512 KB. Needs the runs permission.", ...inRepository },
};

const textResult = (text: string, isError?: true) => ({ content: [{ type: "text" as const, text }], isError });

/**
 * The /mcp handler. Tools hold no logic: each becomes an internal request carrying the caller's own
 * Authorization header, so permissions, repository rules and limits apply once, in the API.
 */
export function createMcp(respond: (req: Request) => Promise<Response>, version: string, log: Logger, tokenRoutes: ReadonlySet<string>) {
  // A tool for a route no API token can reach would be refused for every token: fail at startup, not at the first call.
  for (const [name, { route }] of Object.entries(TOOLS)) {
    if (!tokenRoutes.has(route.replace("/api/", ""))) throw new Error(`MCP tool ${name} uses ${route}, which API tokens cannot reach`);
  }
  const { fetch } = createMcpHandler(
    ({ requestInfo }) => {
      const server = new McpServer({ name: "pipeline", version }, { instructions: INSTRUCTIONS });
      for (const [name, { route, description, properties = {}, required = [], readOnly, destructive, view }] of Object.entries(TOOLS)) {
        const annotations = { ...(readOnly && { readOnlyHint: true }), ...(destructive && { destructiveHint: true }) };
        const inputSchema = fromJsonSchema<Args>({ type: "object", properties, required, additionalProperties: false });
        server.registerTool(name, { description, inputSchema, annotations }, async (args) => {
          const [method, path] = route.split(" ") as [string, string];
          const { id, ...rest } = args;
          const url = new URL(path.replace(":id", String(id)), requestInfo!.url);
          if (method === "GET") for (const [key, value] of Object.entries(rest)) url.searchParams.set(key, String(value));
          const res = await respond(
            new Request(url, {
              method,
              headers: { authorization: requestInfo!.headers.get("authorization")!, "content-type": "application/json" },
              body: method === "GET" ? undefined : JSON.stringify(rest),
            }),
          );
          const text = await res.text();
          if (!res.ok) return textResult(text, true);
          return textResult(view ? JSON.stringify(view(JSON.parse(text))) : text || "Done");
        });
      }
      return server;
    },
    { legacy: "stateless", responseMode: "json", onerror: (error) => log.warn("MCP request failed", { error }) },
  );
  return fetch;
}

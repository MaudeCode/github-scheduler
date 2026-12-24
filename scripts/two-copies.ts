/**
 * Runs two containers of IMAGE on one Postgres database, behind a round-robin proxy and against a fake GitHub both in
 * this process, and checks what README "Two copies" says of them. scripts/container-smoke.sh runs the scenarios side by
 * side, each with a Postgres of its own:
 *
 *   scripts/with-postgres.sh bun scripts/two-copies.ts IMAGE update|kill|outage [PREVIOUS_IMAGE]
 *
 * The update is from PREVIOUS_IMAGE, by default the last published one.
 */
import { $ } from "bun";
import { createHmac } from "node:crypto";
import { FakeGitHub, TAG_LAST_RELEASE } from "../src/fake-github";

const [image, scenario, given] = process.argv.slice(2);
const { POSTGRES_CONTAINER: postgres, CONTAINER_DATABASE_URL } = process.env;
if (!image || !scenario || !postgres || !CONTAINER_DATABASE_URL) throw new Error("Usage: scripts/with-postgres.sh bun scripts/two-copies.ts IMAGE update|kill|outage [PREVIOUS_IMAGE]");

const PUBLISHED = "ghcr.io/maudecode/pipeline:latest";
/** The version the image under test runs as, so that its files are ones a browser keeps. */
const VERSION = "999.0.0";
const TOKEN = "smoke-operator-token-0123456789";
/** How often the proxy asks each copy whether it is ready, well within the 5 seconds a leaving copy goes on serving. */
const PROBE_MS = 1_000;
const [api, web] = ["example-org/api", "example-org/web"];
const prefix = `pipeline-copies-${process.pid}`;
const started = performance.now();
const say = (what: string) => console.log(`[${scenario} ${((performance.now() - started) / 1000).toFixed(1)}s] ${what}`);

function check(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(`Failed: ${what}`);
}

/** Wait until `look` gives something, and give that. It may throw meanwhile. */
async function until<T>(what: string, look: () => T | Promise<T>, withinMs = 30_000): Promise<Exclude<NonNullable<T>, false>> {
  let last: unknown;
  for (const giveUpAt = performance.now() + withinMs; performance.now() < giveUpAt; await Bun.sleep(100)) {
    try {
      const found = await look();
      if (found) return found as Exclude<NonNullable<T>, false>;
      last = found;
    } catch (err) {
      last = err;
    }
  }
  throw new Error(`Not within ${withinMs / 1000} seconds: ${what}`, { cause: last });
}

// GitHub: one repository dispatched to by hand and released, and one dispatched to every minute throughout.
const github = FakeGitHub.start([api, web]);
for (const repository of [api, web]) {
  github.setWorkflows(repository, [{ name: "Nightly", path: ".github/workflows/nightly.yml", content: "on: workflow_dispatch\n" }, TAG_LAST_RELEASE]);
  github.setRefs(repository, { defaultBranch: "main", branches: ["main"], tags: ["v1.0.0"] });
}
const head = github.commit(api, "feat: something to release");
/** The fake answers on this machine's loopback address alone, which a container can't reach. */
const reachable = Bun.serve({
  hostname: "0.0.0.0", port: 0, idleTimeout: 120,
  async fetch(req) {
    const { pathname, search } = new URL(req.url);
    return fetch(`${github.url}${pathname}${search}`, { method: req.method, headers: req.headers, body: req.method === "GET" ? undefined : await req.arrayBuffer(), redirect: "manual" });
  },
});

type Copy = { name: string; version: string; url: string; /** In the proxy's rotation. */ ready: boolean };
const copies: Copy[] = [];

/** What a version's address was answered with by a copy of another version, and those of them a browser would keep. */
let crossed = 0;
const wronglyKept: string[] = [];
let turn = 0;
/** An event stream that ends when its copy dies, which is no error of the proxy's to report. */
async function* quietly(stream: ReadableStream<Uint8Array>) {
  try {
    yield* stream;
  } catch {}
}
/** Round robin over the copies that say they are ready. It tries no request twice, so none of them hides a failure. */
const proxy = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 120,
  async fetch(req) {
    const ready = copies.filter((c) => c.ready);
    const copy = ready[turn++ % ready.length];
    if (!copy) return new Response("No copy is ready", { status: 503 });
    const { pathname, search } = new URL(req.url);
    let res: Response;
    try {
      res = await fetch(`${copy.url}${pathname}${search}`, { method: req.method, headers: req.headers, body: req.method === "GET" ? undefined : await req.arrayBuffer(), redirect: "manual", signal: req.signal });
    } catch (err) {
      return new Response(`${copy.name}: ${(err as Error).message}`, { status: 502 });
    }
    const asked = pathname.match(/^\/v\/([^/]+)\//)?.[1];
    if (asked && asked !== copy.version) {
      crossed++;
      const kept = res.headers.get("cache-control");
      if (kept !== "no-store") wronglyKept.push(`${pathname} from ${copy.version}: ${kept}`);
    }
    const headers = new Headers(res.headers);
    headers.set("x-copy", copy.name);
    const stream = headers.get("content-type") === "text/event-stream" && res.body;
    return new Response(stream ? (quietly(stream) as unknown as BodyInit) : res.body, { status: res.status, headers });
  },
});
const site = `http://127.0.0.1:${proxy.port}`;
const readiness = async (copy: Copy, withinMs = 10_000) => {
  const res = await fetch(`${copy.url}/readyz`, { signal: AbortSignal.timeout(withinMs) });
  const { version, backgroundWork } = (await res.json()) as { version: string; backgroundWork: boolean | null };
  return { ready: res.status === 200, code: res.status, version, backgroundWork };
};
const probe = setInterval(() => {
  for (const copy of copies) void readiness(copy, PROBE_MS).then((r) => (copy.ready = r.ready), () => (copy.ready = false));
}, PROBE_MS);

const databaseUrl = Object.assign(new URL(CONTAINER_DATABASE_URL), { hostname: "postgres", port: "5432", pathname: "/copies" }).href;
const containers: string[] = [];

async function start(from: string, version: string): Promise<Copy> {
  const name = `${prefix}-${containers.length + 1}`;
  containers.push(name);
  const env = {
    PIPELINE_VERSION: version, OPERATOR_TOKEN: TOKEN, COOKIE_SECURE: "false", DATABASE_URL: databaseUrl,
    GITHUB_APP_ID: github.appId, GITHUB_APP_PRIVATE_KEY: github.privateKeyPem, GITHUB_API_URL: `http://host.docker.internal:${reachable.port}`,
  };
  await $`docker run -d --name ${name} --network ${prefix} --add-host host.docker.internal:host-gateway -p 127.0.0.1::8080 ${Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`])} ${from}`.quiet();
  const copy = { name, version, url: `http://${(await $`docker port ${name} 8080/tcp`.text()).trim().split("\n")[0]}`, ready: false };
  copies.push(copy);
  await until(`${name} is ready`, () => copy.ready);
  check((await readiness(copy)).version === version, `${name} reports version ${version}`);
  return copy;
}

/** Stop a copy as an update does, with SIGTERM. The proxy goes on asking it, as nothing told it of the stop. */
async function stop(copy: Copy): Promise<void> {
  await $`docker stop --time 60 ${copy.name}`.quiet();
  copies.splice(copies.indexOf(copy), 1);
  const code = (await $`docker inspect -f ${"{{.State.ExitCode}}"} ${copy.name}`.text()).trim();
  check(code === "0", `${copy.name} stops by itself (its exit code was ${code})`);
}

let cookie = "";
async function ask(method: string, path: string, body?: unknown, at = site) {
  const res = await fetch(`${at}${path}`, { method, headers: { cookie, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
  const text = await res.text();
  return { status: res.status, copy: res.headers.get("x-copy"), revision: res.headers.get("x-scheduler-revision"), text, body: res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null };
}
async function get(path: string, at?: string) {
  const answer = await ask("GET", path, undefined, at);
  check(answer.status === 200, `GET ${path} answered ${answer.status}: ${answer.text.slice(0, 200)}`);
  return answer;
}

/** What a page's event stream does (public/lib/api.js): follow the change log, and after a dropped stream ask for what came since. */
class OpenPage {
  private revision: string;
  readonly heard: { resource: string; repository?: string; id?: number }[] = [];
  /** Times it was told of a change without having been told of the one before, and would have had to read everything. */
  readonly gaps: string[] = [];
  connected = false;

  constructor(revision: string) {
    this.revision = revision;
    void this.follow();
  }

  /** Whether it has been told of everything up to a revision. */
  knows(revision: string): boolean {
    return Number(this.revision.split(":")[1]) >= Number(revision.split(":")[1]);
  }

  private async follow(): Promise<void> {
    for (;;) {
      try {
        const res = await fetch(`${site}/api/events?scoped=1&since=${encodeURIComponent(this.revision)}`, { headers: { cookie } });
        if (res.ok) {
          let text = "";
          const decoder = new TextDecoder();
          for await (const chunk of res.body!) {
            const parts = (text += decoder.decode(chunk, { stream: true })).split("\n\n");
            text = parts.pop()!;
            for (const part of parts) this.event(part);
          }
        }
      } catch {
        // Dropped, as a browser sees it when a copy dies.
      }
      this.connected = false;
      // The `retry` the stream asks for.
      await Bun.sleep(3_000);
    }
  }

  private event(part: string): void {
    const name = part.match(/^event: (.+)$/m)?.[1];
    if (!name) return;
    const data = JSON.parse(part.match(/^data: (.+)$/m)![1]!);
    if (!data.changes || (name === "change" && data.previous !== this.revision)) this.gaps.push(part);
    this.revision = data.revision;
    this.heard.push(...(data.changes ?? []));
    this.connected = true;
  }
}

/** Make a change, and see every open page told of it and of all before it. */
async function changeReaches(pages: OpenPage[], when: string): Promise<void> {
  const { schedules } = (await get("/api/schedules")).body;
  const { id } = schedules.find((s: { name: string }) => s.name === "By hand");
  for (const action of ["pause", "resume"]) check((await ask("POST", `/api/schedules/${id}/${action}`)).status === 200, `a schedule can be changed ${when}`);
  const { revision } = await get("/api/schedules");
  await until(`every open page hears of a change made ${when}`, () => pages.every((p) => p.knows(revision!)));
  const gaps = pages.flatMap((p) => p.gaps);
  check(!gaps.length, `open pages are told of each change, in order: ${gaps[0]}`);
}

/** People at work without a pause: page loads with their scripts, reads and writes. `stop` gives the requests made and those that failed. */
function traffic() {
  let going = true;
  let requests = 0;
  const failed: string[] = [];
  const good = (what: string, answer: { status: number; copy: string | null; text: string }, ok = answer.status === 200) => {
    requests++;
    if (!ok) failed.push(`${what} answered ${answer.status} by ${answer.copy ?? "the proxy"}: ${answer.text.slice(0, 200)}`);
  };
  const person = async (i: number) => {
    while (going) {
      try {
        const page = await ask("GET", "/releases");
        const script = page.text.match(/src="(\/v\/[^"]+\/releases\.js)"/)?.[1];
        good("the Releases page", page, page.status === 200 && Boolean(script));
        if (script) for (const file of [script, script.replace("releases.js", "lib/api.js")]) good(file, await ask("GET", file));
        good("the schedules", await ask("GET", "/api/schedules"));
        const token = await ask("POST", "/api/tokens", { name: `Traffic ${i} ${requests}`, permissions: { read: "all" }, repositories: null, limits: {} });
        good("a new token", token, token.status === 201);
        if (token.status === 201) good("removing a token", await ask("DELETE", `/api/tokens/${token.body.token.id}`).then((a) => ({ ...a, status: a.status === 204 ? 200 : a.status })));
      } catch (err) {
        failed.push(String(err));
      }
      await Bun.sleep(50);
    }
  };
  const people = [0, 1, 2].map(person);
  return {
    get requests() {
      return requests;
    },
    async stop() {
      going = false;
      await Promise.all(people);
      return { requests, failed };
    },
  };
}

/** Replace both copies one at a time, with people at work and pages open. */
async function replaceBoth(from: string, version: string, pages: OpenPage[]): Promise<void> {
  const people = traffic();
  for (const old of [...copies]) {
    await stop(old);
    const fresh = await start(from, version);
    // Some traffic on this pair, which on an update is of two versions.
    const enough = people.requests + 60;
    await until("some more requests are made", () => people.requests >= enough);
    await changeReaches(pages, `with ${fresh.name} in place of ${old.name}`);
  }
  const { requests, failed } = await people.stop();
  check(!failed.length, `no request fails while both copies are replaced (${failed.length} of ${requests} did):\n${failed.slice(0, 5).join("\n")}`);
  say(`Replaced both copies: ${requests} requests, none failed, and ${pages.length} open pages heard of every change`);
}

const dispatched = (repository: string, workflow: string) => github.dispatchRequests.filter((d) => d.repository === repository && d.workflow === workflow);

/** Finish a run and have GitHub tell of it, by whichever copy the delivery reaches. */
async function finishRun(id: number, secret: string): Promise<void> {
  github.completeRun(id);
  const body = JSON.stringify(github.webhookPayload("workflow_run", github.runs.find((r) => r.id === id)!));
  const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  const res = await fetch(`${site}/webhooks/github`, { method: "POST", body, headers: { "content-type": "application/json", "x-github-event": "workflow_run", "x-hub-signature-256": signature } });
  check(res.status === 204, `a delivery is taken (${res.status})`);
}

/** The image to update from, and the version it is taken to be. */
async function previous(): Promise<[string, string]> {
  const from = given ?? PUBLISHED;
  if (!given) await $`docker pull -q ${from}`.quiet();
  // 2.1.0 was the last without Postgres and without the wait on SIGTERM, so nothing can be updated from it like this.
  // Until a later one is published, the image under test stands in for it under another version.
  const { exitCode } = await $`docker run --rm ${from} grep -q STOP_DELAY_SECONDS src/config.ts`.quiet().nothrow();
  if (exitCode && !given) {
    say(`${from} is from before two copies could be updated in turn; updating from ${image} as another version instead`);
    return [image!, "998.0.0"];
  }
  const version = (await $`docker run --rm ${from} printenv PIPELINE_VERSION`.text()).trim();
  say(`Updating from ${from} (${version})`);
  return [from, version];
}

/** Two copies on an empty database, someone signed in through both, a page open on each and a schedule for every minute. */
async function begin(from: string, version: string) {
  await start(from, version);
  await start(from, version);
  const login = await fetch(`${site}/login`, { method: "POST", body: new URLSearchParams({ token: TOKEN }), redirect: "manual" });
  check(login.status === 303, `signing in is accepted (${login.status})`);
  cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const answers = [await get("/api/schedules"), await get("/api/schedules")];
  check(answers[0]!.copy !== answers[1]!.copy, "both copies know the session one of them started");
  const pages = answers.map((a) => new OpenPage(a.revision!));
  await until("both pages are connected", () => pages.every((p) => p.connected));
  const secret = (await ask("POST", "/api/webhook")).body.secret as string;
  const create = async (name: string, repository: string, cron: string): Promise<number> => {
    const created = await ask("POST", "/api/schedules", { name, repository, cron, workflow: "nightly.yml", ref: "main", timezone: "UTC" });
    check(created.status === 201, `a schedule is created: ${created.text}`);
    return created.body.schedule.id;
  };
  await create("Every minute", web, "* * * * *");
  return { pages, secret, byHand: await create("By hand", api, "0 3 1 1 *") };
}

const history = async (scheduleId: number) => (await get(`/api/occurrences?scheduleId=${scheduleId}`)).body.occurrences as any[];
const release = (tag: string, at?: string) => ask("POST", "/api/releases", { repository: api, tag, sha: head }, at);

/** Sign in, run a schedule, and cut a release and follow it, each asked of, told to and read from whichever copy is next. */
async function use({ pages, secret, byHand }: Awaited<ReturnType<typeof begin>>): Promise<void> {
  const triggered = await ask("POST", `/api/schedules/${byHand}/trigger`);
  check(triggered.body?.occurrence?.latestAttempt.dispatch.state === "accepted", `a schedule is run: ${triggered.text}`);
  await finishRun(triggered.body.occurrence.latestAttempt.run.id, secret);
  await until("the schedule's run is seen to succeed", async () => (await history(byHand))[0].latestAttempt.workflow?.conclusion === "success");
  const first = await release("v1.1.0");
  check(first.status === 202, `a release is cut: ${first.text}`);
  const again = await release("v1.1.0");
  check(again.status === 200 && again.body.release.run.id === first.body.release.run.id && again.copy !== first.copy, `cutting it again at the other copy names the same run: ${again.text}`);
  for (const page of pages) page.heard.length = 0;
  await finishRun(first.body.release.run.id, secret);
  await until("both pages hear of the release's progress", () => pages.every((p) => p.heard.some((c) => c.resource === "release" && c.repository === api)));
  await until("the release is seen from both copies", async () => {
    const seen = [await get(`/api/releases?repository=${api}`), await get(`/api/releases?repository=${api}`)];
    return seen[0]!.copy !== seen[1]!.copy && seen.every((a) => a.body.latest.tag === "v1.1.0");
  });
  say("Signed in, ran a schedule, and cut and followed a release across both copies");
}

/** The schedule that is due every minute was dispatched, by whichever copy was first, and by no other as well. */
async function eachMinuteOnce(): Promise<void> {
  const minutes = await until("a scheduled dispatch is recorded", async () => {
    const recorded = ((await get("/api/occurrences?limit=500")).body.occurrences as any[]).filter((o) => o.repository === web && o.attempts.length);
    return recorded.length > 0 && recorded.length === dispatched(web, "nightly.yml").length && recorded;
  }, 90_000);
  check(minutes.every((o) => o.attempts.length === 1), "each scheduled minute was dispatched once");
  say(`${minutes.length} scheduled minutes were dispatched meanwhile, once each`);
}

const scenarios: Record<string, () => Promise<void>> = {
  /** From the last release to this image, and from this image to itself. */
  async update() {
    const [from, fromVersion] = await previous();
    const world = await begin(from, fromVersion);
    await replaceBoth(image, VERSION, world.pages);
    check(crossed > 0, "a copy was asked for a file of another version");
    check(!wronglyKept.length, `no answer from another version is kept under a version's address: ${wronglyKept[0]}`);
    say(`${crossed} files were asked of a copy of another version, and none of the answers may be kept`);
    await use(world);
    await replaceBoth(image, VERSION, world.pages);
    await eachMinuteOnce();
  },

  /** The copy with the background work dies once GitHub has taken a dispatch and a release from it, and before it is answered. */
  async kill() {
    const { pages, byHand } = await begin(image, VERSION);
    const states = await Promise.all(copies.map(async (copy) => ({ copy, works: (await readiness(copy)).backgroundWork })));
    check(states.filter((s) => s.works).length === 1, "one copy does the background work");
    const doomed = states.find((s) => s.works)!.copy;
    const other = states.find((s) => !s.works)!.copy;
    const holds = ["nightly.yml", "release.yml"].map((workflow) => github.holdNext(`/repos/${api}/actions/workflows/${workflow}/dispatches`));
    const lost = [ask("POST", `/api/schedules/${byHand}/trigger`, undefined, doomed.url), release("v1.1.0", doomed.url)].map((asked) => asked.catch(() => null));
    await Promise.all(holds.map((h) => h.captured));
    await $`docker kill ${doomed.name}`.quiet();
    const killedAt = performance.now();
    for (const hold of holds) hold.release();
    await Promise.all(lost);
    // A probe under way as it died may still say that it is ready; the next one can't.
    await until(`the proxy leaves ${doomed.name} out`, () => !doomed.ready, 2 * PROBE_MS);
    const people = traffic();
    await until("the other copy takes over the background work", async () => (await readiness(other)).backgroundWork, 60_000 - (performance.now() - killedAt));
    say(`The other copy took over the background work ${Math.round((performance.now() - killedAt) / 1000)} seconds after the kill`);
    // GitHub may have been asked for v1.1.0, so it is not asked again: its run is found.
    const found = await until("v1.1.0 is found to be under way", async () => {
      const answer = await release("v1.1.0");
      check([200, 503].includes(answer.status), `cutting v1.1.0 again starts nothing: ${answer.status} ${answer.text}`);
      return answer.status === 200 && answer;
    });
    check(found.body.release.run.id === github.runs.find((r) => r.inputs.tag === "v1.1.0")!.id, "the run found is the one the dead copy started");
    const { requests, failed } = await people.stop();
    check(!failed.length, `the other copy serves from the next probe on (${failed.length} of ${requests} failed):\n${failed.slice(0, 5).join("\n")}`);
    check((await history(byHand)).length === 1 && (await history(byHand))[0].latestAttempt.dispatch.state !== "pending", "the dead copy's dispatch is no longer waited for");
    check(dispatched(api, "nightly.yml").length === 1 && dispatched(api, "release.yml").length === 1, "the schedule and the release were each dispatched once");
    await changeReaches(pages, "after a copy was killed");
    say(`Killed a copy mid-dispatch and mid-release: ${requests} requests to the other, none failed, and nothing was dispatched twice`);
    await eachMinuteOnce();
  },

  async outage() {
    const { pages } = await begin(image, VERSION);
    await $`docker stop ${postgres}`.quiet();
    const unready = async () => (await Promise.all(copies.map((c) => readiness(c, 20_000)))).every((r) => r.code === 503);
    await until("both copies say they are not ready", unready);
    // Longer than a tick, so each has tried its work without the database too.
    await Bun.sleep(16_000);
    check(await unready(), "both copies go on saying so");
    for (const { name } of copies) check((await $`docker inspect -f ${"{{.State.Running}}"} ${name}`.text()).trim() === "true", `${name} stays up without Postgres`);
    await $`docker start ${postgres}`.quiet();
    await until("both copies are ready again", () => copies.every((c) => c.ready));
    await changeReaches(pages, "after Postgres came back");
    say("Stopped Postgres: both copies said so, stayed up and recovered");
  },
};

async function run(): Promise<void> {
  const play = scenarios[scenario!];
  if (!play) throw new Error(`No scenario is named ${scenario}`);
  await $`docker network create ${prefix}`.quiet();
  await $`docker network connect --alias postgres ${prefix} ${postgres}`.quiet();
  await $`docker exec ${postgres} createdb -U postgres copies`.quiet();
  await play();
  say(`Passed for ${image}`);
}

let failure: unknown;
try {
  await run();
} catch (err) {
  failure = err;
  console.error(err);
  for (const name of containers) console.error(`--- ${name}\n${await $`docker logs ${name} 2>&1`.nothrow().text().then((log) => log.split("\n").filter((line) => !line.includes('"msg":"request"')).slice(-40).join("\n"))}`);
}
clearInterval(probe);
for (const name of containers) await $`docker rm -f ${name}`.quiet().nothrow();
await $`docker network disconnect -f ${prefix} ${postgres}`.quiet().nothrow();
await $`docker network rm ${prefix}`.quiet().nothrow();
process.exit(failure ? 1 : 0);

import { mock, test } from "bun:test";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import type { Json } from "../src/env";
import { ai, bucket, env as bindings, posts } from "./bindings";
import { d1, migrated } from "./d1";
import { engine, settle } from "./harness";

/**
 * Runs a video that `experiments/scripts/replay-extract.py` extracted through the real pipeline, with real Workers AI
 * models, and sends its trace to a real Sentry project. Only the container, R2, D1 and Vectorize are stand-ins. It
 * calls paid models, so `bun test` leaves this file out:
 *
 *   REPLAY_DIR=<extract dir> REPLAY_OUT=<mentions.json> REPLAY_DSN=<dsn> CF_ACCOUNT_ID=<id> CF_TOKEN=<token> \
 *   [REPLAY_LABEL=<name>] [FRAME_MODEL=<model>] [READ_ALOUD_MODEL=<model>] pnpm test:replay
 *
 * The trace goes to the Sentry environment `eval`, so it stays apart from production.
 */
mock.module("cloudflare:workers", () => ({ WorkflowEntrypoint: class {} }));

mock.module("cloudflare:workflows", () => ({ NonRetryableError: class NonRetryableError extends Error { name = "NonRetryableError"; } }));

const need = (name: string) => Bun.env[name] || (() => { throw new Error(`set ${name}`); })();
const dir = need("REPLAY_DIR");
const Manifest = Schema.Struct({ videoId: Schema.String });
const manifestJson = readFileSync(join(dir, "manifest.json"), "utf8");
const { videoId } = Schema.decodeUnknownSync(Schema.fromJsonString(Manifest))(manifestJson);
const done = { state: "done", stage: "done", error: null, manifest: JSON.parse(manifestJson) };

mock.module("@cloudflare/containers", () => ({
  Container: class {},
  ContainerProxy: class {},
  getContainer: () => ({
    watchJob: async () => {},
    destroy: async () => {},
    fetch: async (_url: string, init?: RequestInit) => (init?.method === "POST" ? Response.json({ protocol: 3 }) : Response.json(done)),
  }),
}));

const { VideoPipeline } = await import("../src/workflow");

/** A failed call carries its HTTP status, which the app's retries read. */
class ModelError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const Reply = Schema.Struct({ result: Schema.optional(Schema.Unknown) });

/**
 * One request to the REST API. The binding reaches Workers AI inside Cloudflare, so a request from this machine that
 * fails on the way, such as a TLS handshake, is sent again instead of failing the run.
 */
async function post(url: string, body: string, attempt = 0): Promise<Response> {
  try {
    return await fetch(url, { method: "POST", headers: { authorization: `Bearer ${need("CF_TOKEN")}`, "content-type": "application/json" }, body });
  } catch (err) {
    if (attempt >= 4) throw err;
    await Bun.sleep(1000 * 2 ** attempt);

    return post(url, body, attempt + 1);
  }
}

/** Workers AI over its REST API, as the binding would answer. */
const workersAi = ai(async (model, inputs) => {
  const res = await post(`https://api.cloudflare.com/client/v4/accounts/${need("CF_ACCOUNT_ID")}/ai/run/${model}`, JSON.stringify(inputs));

  const text = await res.text();

  if (!res.ok) throw new ModelError(res.status, `${res.status} ${text.slice(0, 300)}`);

  // SAFETY: the app decodes every model answer with its own schema, as it does the binding's.
  return Schema.decodeUnknownSync(Schema.fromJsonString(Reply))(text).result as Json;
});

test("replay a video through the pipeline with real models", async () => {
  const objects = new Map<string, Blob>();

  for (const size of ["f640", "f1920"]) {
    for (const file of readdirSync(join(dir, size))) objects.set(`videos/${videoId}/${size}/${file}`, Bun.file(join(dir, size, file)));
  }

  objects.set(`videos/${videoId}/words.json`, Bun.file(join(dir, "words.json")));
  const db = migrated();

  db.query("INSERT INTO videos (id, source, status, updated_at) VALUES (?, 'theo', 'pending', ?)").run(videoId, new Date().toISOString());

  const env = {
    ...bindings({ DB: d1(db), BUCKET: bucket(objects), AI: workersAi, POSTS: posts() }),
    SENTRY_DSN: need("REPLAY_DSN"),
    SENTRY_ENVIRONMENT: "eval",
    FRAME_MODEL: Bun.env.FRAME_MODEL || undefined,
    READ_ALOUD_MODEL: Bun.env.READ_ALOUD_MODEL || undefined,
  };

  const label = Bun.env.REPLAY_LABEL || "replay";
  const event = { instanceId: `${videoId}_${label}_${Date.now().toString(36)}`, payload: { videoId, source: "theo" } };
  const step = engine([], new Map([["extract-done", done]]));

  // The first invocation suspends at the extract event; the second replays the cached steps and finishes.
  void new VideoPipeline(env).run(event, step).catch(() => {});
  await settle(300);
  await new VideoPipeline(env).run(event, step);
  await settle(5000);

  const mentions = db.query("SELECT handle, display_name, text, first_seen, last_seen, frame_second, read_aloud_p, read_aloud_at, quote FROM mentions ORDER BY first_seen").all();
  writeFileSync(need("REPLAY_OUT"), JSON.stringify({ label, instanceId: event.instanceId, frameModel: env.FRAME_MODEL ?? null, readAloudModel: env.READ_ALOUD_MODEL ?? null, mentions }, null, 1));
  console.log(`${label}: ${mentions.length} mentions, trace of instance ${event.instanceId}`);
}, 3_600_000);

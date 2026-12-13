// Scores what the pipeline stored for the labeled video against the hand labels: which posts on screen it found
// (gt.json), and whether it called each labeled post read aloud (labels.ts) at a read-aloud threshold.
//   bun score-replay.ts <dataDir> <threshold,threshold> <replay.json>...
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { LABELS } from "./labels";

const [dir, thresholdList, ...files] = Bun.argv.slice(2);
const thresholds = thresholdList.split(",").map(Number);

const Interval = Schema.Struct({ start: Schema.String, end: Schema.String, handles: Schema.Array(Schema.String) });

const Case = Schema.Struct({ id: Schema.Number, words: Schema.Array(Schema.Tuple([Schema.Number, Schema.String])) });

const Mention = Schema.Struct({
  handle: Schema.String,
  text: Schema.String,
  first_seen: Schema.Number,
  last_seen: Schema.Number,
  read_aloud_p: Schema.NullOr(Schema.Number),
  read_aloud_at: Schema.NullOr(Schema.Number),
});

const Replay = Schema.Struct({ label: Schema.String, mentions: Schema.Array(Mention) });

const read = <A>(schema: Schema.Codec<A>, path: string) => Schema.decodeUnknownSync(Schema.fromJsonString(schema))(readFileSync(path, "utf8"));
const seconds = (mmss: string) => mmss.split(":").reduce((total, part) => total * 60 + Number(part), 0);
const sameHandle = (a: string, b: string) => a.toLowerCase().replace(/^@/, "") === b.toLowerCase().replace(/^@/, "");

// The reader and the labels can differ on a capital I and a small l, as in "Imao" and "lmao".
const plain = (text: string) => text.toLowerCase().replace(/i/g, "l").replace(/\s+/g, " ");

// Labels were sampled every 4 s, so an interval runs 3 s past its last label.
const intervals = read(Schema.Array(Interval), join(dir, "gt.json")).map((g) => ({ from: seconds(g.start), to: seconds(g.end) + 3, handles: g.handles }));
const windows = new Map(read(Schema.Array(Case), join(dir, "cases.json")).map((c) => [c.id, { from: c.words[0][0], to: c.words.at(-1)![0] }]));

type Stored = typeof Mention.Type;

const overlaps = (m: Stored, from: number, to: number) => m.first_seen <= to && m.last_seen >= from;

/** The stored mention a label is about: the same author on screen in the label's stretch, with the label's text if one has it. */
function labeled(mentions: readonly Stored[], [id, handle, prefix]: (typeof LABELS)[number]) {
  const window = windows.get(id)!;
  const candidates = mentions.filter((m) => sameHandle(m.handle, handle) && overlaps(m, window.from, window.to));

  return candidates.find((m) => plain(m.text).includes(plain(prefix))) ?? (candidates.length === 1 ? candidates[0] : undefined);
}

for (const file of files) {
  const { label, mentions } = read(Replay, file);
  const pairs = intervals.flatMap((g) => g.handles.map((handle) => ({ g, handle })));
  const found = pairs.filter(({ g, handle }) => mentions.some((m) => sameHandle(m.handle, handle) && overlaps(m, g.from - 5, g.to + 5)));
  console.log(`=== ${label}: ${mentions.length} posts stored; ${found.length}/${pairs.length} labeled (stretch, author) pairs found`);

  // One stored post can hold several labeled ones, as a quote holds the post it quotes. It was read if any of them was.
  const truth = new Map<Stored, boolean>();
  const missing: string[] = [];

  for (const l of LABELS) {
    const m = labeled(mentions, l);

    if (!m) missing.push(`${l[1]} "${l[2]}"`);
    else truth.set(m, (truth.get(m) ?? false) || l[3]);
  }

  console.log(`  labeled posts not stored: ${missing.length ? missing.join(", ") : "none"}`);

  // The site shows a post as read only when Clairic also found where it was read, which `read_aloud_at` records. The run
  // looked for that place at the configured threshold, so a threshold below it cannot be scored from what was stored.
  const shownRead = (m: Stored, t: number) => (m.read_aloud_p ?? 0) >= t && m.read_aloud_at !== null;

  for (const t of thresholds) {
    const wrong = [...truth].filter(([m, wasRead]) => shownRead(m, t) !== wasRead);
    const list = wrong.map(([m, wasRead]) => `${m.handle} "${m.text.slice(0, 30).replace(/\n/g, " ")}" p=${m.read_aloud_p}${m.read_aloud_at === null && (m.read_aloud_p ?? 0) >= t ? ", no quote found" : ""} (${wasRead ? "was read" : "not read"})`);
    console.log(`  read aloud at p >= ${t}: ${truth.size - wrong.length}/${truth.size} right${list.length ? `; wrong: ${list.join("; ")}` : ""}`);
  }

  const scores = (wasRead: boolean) => [...truth].flatMap(([m, r]) => (r === wasRead ? [m.read_aloud_p ?? 0] : [])).sort((a, b) => a - b);
  const reads = scores(true);
  const notReads = scores(false);
  console.log(`  lowest p of a read post ${reads[0]}, highest p of an unread post ${notReads.at(-1)}`);
}

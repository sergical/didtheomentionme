// Did the speaker read a given on-screen post aloud, and where? Compares clairic, Clef, Clef 2 and a lexical baseline
// on caption windows around each ground-truth interval.
//   bun readaloud.ts <cases.json> <out.jsonl>
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { Schema } from "effect";
import { LABELS } from "./labels";
import { run, type Answer } from "./workers-ai";


// What counts as yes and no for Clef 2, which without them says yes to posts on the same topic that were not read.
const READ_CRITERIA = {
  true: "The speaker says the post's own words, or restates its specific claim in other words.",
  false: "The speaker only talks about the same topic, reacts to it, or reads a different post.",
};

const STOP = new Set("the a an and or of to in on for is are was it this that with be at by as so i you we they he she my your our their just not but have has had from".split(" "));
const tokens = (s: string) => s.toLowerCase().match(/[a-z0-9$.%]+/g)?.map((t) => t.replace(/\.$/, "")).filter((t) => t.length > 1 && !STOP.has(t)) ?? [];

function lexical(post: string, words: readonly (readonly [number, string])[]) {
  const want = new Set(tokens(post));
  const said = words.map(([t, w]) => [t, tokens(w)[0]] as const);
  const width = Math.max(8, want.size * 2);
  let best = { score: 0, t: 0 };

  for (let i = 0; i < said.length; i++) {
    const hit = new Set(said.slice(i, i + width).flatMap(([, w]) => (w && want.has(w) ? [w] : [])));
    const score = hit.size / Math.max(1, want.size);

    if (score > best.score) best = { score, t: said[i][0] };
  }

  return best;
}

/** A stretch of a video: the posts on screen in it, and the words said in it with their times. */
const Case = Schema.Struct({
  id: Schema.Number,
  posts: Schema.Array(Schema.Struct({ handle: Schema.String, text: Schema.String })),
  words: Schema.Array(Schema.Tuple([Schema.Number, Schema.String])),
});

const cases = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Case)))(readFileSync(Bun.argv[2], "utf8"));
const out = Bun.argv[3];

writeFileSync(out, "");

/** The labeled post of a case, and the case's words. A label that names no post is a mistake in `LABELS`. */
function labeled(id: number, handle: string, prefix: string) {
  const found = cases.find((c) => c.id === id);
  const post = found?.posts.find((p) => p.handle === handle && p.text.startsWith(prefix));

  if (!found || !post) throw new Error(`no post by ${handle} that starts with "${prefix}" in case ${id}`);

  return { post, words: found.words };
}

/** What Clairic found, with the time of the first word of its quote. */
function quoteFound(answer: Answer, timeAt: (char: number) => number | undefined) {
  const q = answer.answers?.quote;

  return { value: q?.value, guess: q?.guess, p_null: q?.p_null, conf: q?.confidence, t: q?.span ? timeAt(q.span[0]) : null, tokens: answer.usage?.input_tokens, error: answer.error };
}

const readProbability = (answer: Answer) => ({ p: answer.answers?.read?.noul, tokens: answer.usage?.input_tokens, error: answer.error });

await Promise.all(
  LABELS.map(async ([id, handle, prefix, read, at]) => {
    const { post, words } = labeled(id, handle, prefix);
    let state = "";
    const offsets: [number, number][] = [];

    for (const [t, w] of words) {
      offsets.push([state.length, t]);
      state += (state ? " " : "") + w;
    }

    const timeAt = (char: number) => offsets.findLast(([o]) => o <= char)?.[1];
    const postRef = `this X post by ${handle}: "${post.text}"`;
    const question = `This is a transcript of a tech streamer while ${postRef} is on screen. Does the speaker read aloud, quote or paraphrase that post's content?`;

    const [clairic, flash, clef, clef2, clef2Criteria] = await Promise.all([
      run("@cf/cloudflare/clairic", {
        model: "clairic",
        state,
        fields: { quote: { type: "text", instructions: `The words where the speaker reads aloud, quotes or paraphrases ${postRef}. Null if the speaker does not.` } },
      }),
      run("@cf/cloudflare/clef-flash", { model: "clef-flash", state, questions: { read: { type: "noul", instructions: question } } }),
      run("@cf/cloudflare/clef", { model: "clef", state, questions: { read: { type: "noul", instructions: question } } }),
      run("@cf/cloudflare/clef-2", { model: "clef-2", state, questions: { read: { type: "noul", instructions: question } } }),
      run("@cf/cloudflare/clef-2", { model: "clef-2", state, questions: { read: { type: "noul", instructions: question, criteria: READ_CRITERIA } } }),
    ]);

    appendFileSync(
      out,
      JSON.stringify({ id, handle, prefix, read, at, clairic: quoteFound(clairic, timeAt), flash: readProbability(flash), clef: readProbability(clef), clef2: readProbability(clef2), clef2Criteria: readProbability(clef2Criteria), lexical: lexical(post.text, words) }) + "\n",
    );
  }),
);

console.log("done");

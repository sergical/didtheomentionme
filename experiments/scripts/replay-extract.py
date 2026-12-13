# Makes from a downloaded video what the container's extract job makes from a YouTube video, with the container's own
# code: the 640 and 1920 px frames, the kept seconds, and words.json from the English auto-captions.
#   python3 replay-extract.py <video.mp4> <captions.en.vtt> <videoId> <title> <outDir>
import json, os, sys, types
from pathlib import Path

# server.py starts the Sentry SDK when imported; a stand-in keeps this run out of Sentry.
class Span:
    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def set_data(self, *_):
        pass


sentry = types.ModuleType("sentry_sdk")
sentry.init = lambda **_: None
sentry.start_span = lambda **_: Span()
sentry.integrations = types.ModuleType("sentry_sdk.integrations")
stdlib = types.ModuleType("sentry_sdk.integrations.stdlib")
stdlib.StdlibIntegration = lambda: None
sys.modules.update({"sentry_sdk": sentry, "sentry_sdk.integrations": sentry.integrations, "sentry_sdk.integrations.stdlib": stdlib})
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "container"))
import server  # noqa: E402

video, vtt, video_id, title, out = sys.argv[1:]
out = Path(out)
out.mkdir(parents=True, exist_ok=True)


class Uploader:
    """The container uploads each file to R2; here the files stay where ffmpeg wrote them."""

    def submit(self, *_args, **_kwargs):
        pass


words = server.parse_vtt(Path(vtt).read_text(encoding="utf-8"))
(out / "words.json").write_text(json.dumps([[round(t, 2), w] for t, w in words], separators=(",", ":")))
# extract_frames deletes the video when it is done, so it gets a link to it, under a name no input file has.
link = out / f".replay-input-{os.getpid()}.mp4"
link.symlink_to(Path(video).resolve())
frames, kept = server.extract_frames(out, link, video_id, Uploader())
duration = float(server.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", video])[1])
manifest = {"videoId": video_id, "title": title, "duration": round(duration), "publishedAt": None, "frames": frames,
            "keptSeconds": kept, "hasCaptions": bool(words), "captionsError": None, "audioChunks": 0}
(out / "manifest.json").write_text(json.dumps(manifest))
print(f"{len(words)} words, {frames} frames kept, last second {kept[-1]}")

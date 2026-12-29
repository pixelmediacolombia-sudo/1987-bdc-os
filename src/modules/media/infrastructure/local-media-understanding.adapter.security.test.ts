import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LocalMediaUnderstandingAdapter } from "@/modules/media/infrastructure/local-media-understanding.adapter";

const ffmpeg = process.env.FFMPEG_CLI_PATH;

test(
  "local FFmpeg accepts ordinary audio but does not follow playlist network references",
  { skip: !ffmpeg || process.platform !== "linux" },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "bdc-media-security-test-"));
    let requests = 0;
    const server = createServer((_request, response) => {
      requests += 1;
      response.end("synthetic segment");
    });
    try {
      const adapter = new LocalMediaUnderstandingAdapter({
        ffmpegExecutable: ffmpeg,
        whisperExecutable: "/bin/true",
        whisperModelPath: "synthetic-model",
        timeoutMs: 10_000,
      });
      const ordinaryAudio = join(directory, "ordinary.ogg");
      execFileSync(ffmpeg!, [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=1",
        "-c:a",
        "libopus",
        ordinaryAudio,
      ]);
      await assert.rejects(
        adapter.understand({ kind: "audio", localPath: ordinaryAudio }),
        /returned empty text/,
      );

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as { port: number }).port;
      const playlist = join(directory, "remote.m3u8");
      await writeFile(
        playlist,
        `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXTINF:1,\nhttp://127.0.0.1:${port}/segment.ts\n#EXT-X-ENDLIST\n`,
      );
      await assert.rejects(adapter.understand({ kind: "audio", localPath: playlist }));
      assert.equal(requests, 0);
    } finally {
      server.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

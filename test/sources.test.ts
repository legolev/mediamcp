import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { MAX_SOURCE_BYTES } from "../src/constants.js";
import { MediaMcpError } from "../src/errors.js";
import { buildDataUrl } from "../src/media/dataUrl.js";
import { fetchSourceImage, loadImageSource, SourceFetchError } from "../src/media/sources.js";

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describe("loadImageSource", () => {
  it("passes valid data URLs through", async () => {
    const url = buildDataUrl("image/png", PNG_BYTES);
    await expect(loadImageSource(url)).resolves.toBe(url);
  });

  it("rejects non-image data URLs", async () => {
    await expect(loadImageSource("data:text/plain;base64,aGk=")).rejects.toThrow(/image data URL/);
  });

  it("passes https URLs through untouched", async () => {
    await expect(loadImageSource("https://example.com/pic.png")).resolves.toBe("https://example.com/pic.png");
  });

  it("rejects non-localhost http URLs", async () => {
    await expect(loadImageSource("http://example.com/pic.png")).rejects.toThrow(/Refusing plain-http/);
  });

  it("reads local files into data URLs, sniffing the real format", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "mediamcp-src-"));
    const file = path.join(dir, "actually-png.jpg"); // wrong extension on purpose
    await writeFile(file, PNG_BYTES);
    const result = await loadImageSource(file);
    expect(result.startsWith("data:image/png;base64,")).toBe(true);
  });

  it("supports file:// URLs", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "mediamcp-src-"));
    const file = path.join(dir, "pic.png");
    await writeFile(file, PNG_BYTES);
    const result = await loadImageSource(`file://${file}`);
    expect(result.startsWith("data:image/png;base64,")).toBe(true);
  });

  it("rejects missing files with an actionable message", async () => {
    await expect(loadImageSource("/definitely/not/here.png")).rejects.toThrow(/not found/);
  });

  it("rejects non-image local files", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "mediamcp-src-"));
    const file = path.join(dir, "notes.txt");
    await writeFile(file, "just text");
    await expect(loadImageSource(file)).rejects.toThrow(/does not look like an image/);
  });
});

describe("fetchSourceImage", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("rejects early on Content-Length over MAX_SOURCE_BYTES and cancels the body", async () => {
    let pulled = 0;
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull() {
          pulled++;
        },
        cancel() {
          canceled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const getReaderSpy = vi.spyOn(stream, "getReader");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(stream, { status: 200, headers: { "content-length": String(MAX_SOURCE_BYTES + 1) } })),
    );

    const err = await fetchSourceImage("https://cdn.example.com/huge.png", { redirect: "error" }).catch((e) => e);
    expect(err).toBeInstanceOf(SourceFetchError);
    expect(err).toBeInstanceOf(MediaMcpError);
    expect((err as MediaMcpError).status).toBeUndefined();
    expect(String(err)).toContain("exceeds the 20 MB limit");
    expect(getReaderSpy).not.toHaveBeenCalled();
    expect(pulled).toBe(0);
    expect(canceled).toBe(true);
  });

  it("cancels streamed bodies once cumulative bytes pass MAX_SOURCE_BYTES", async () => {
    const chunkSize = 5 * 1024 * 1024;
    let pulled = 0;
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        const chunk = new Uint8Array(chunkSize);
        if (pulled === 1) chunk.set(PNG_BYTES, 0);
        controller.enqueue(chunk);
      },
      cancel() {
        canceled = true;
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(stream, { status: 200, headers: { "content-type": "image/png" } })),
    );

    const err = await fetchSourceImage("https://cdn.example.com/stream.png", { redirect: "error" }).catch((e) => e);
    expect(err).toBeInstanceOf(SourceFetchError);
    expect(String(err)).toContain("exceeds the 20 MB limit");
    expect(canceled).toBe(true);
    // 4 chunks = 20 MB; the 5th chunk crosses the cap and cancels before streaming 300 MB.
    expect(pulled).toBeLessThanOrEqual(6);
  });

  it("wraps body-read errors and timeouts in a status-less MediaMcpError", async () => {
    const timeoutErr = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(PNG_BYTES.slice(0, 4));
      },
      pull(controller) {
        controller.error(timeoutErr);
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(stream, { status: 200 })));

    const err = await fetchSourceImage("https://cdn.example.com/slow.png", { redirect: "error" }).catch((e) => e);
    expect(err).toBeInstanceOf(SourceFetchError);
    expect(err).toBeInstanceOf(MediaMcpError);
    expect((err as MediaMcpError).status).toBeUndefined();
    expect(String(err)).toContain("Failed to fetch source image https://cdn.example.com");
    expect(String(err)).toContain("timeout");
  });

  it("wraps real mid-stream AbortSignal timeouts in a status-less MediaMcpError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL, init?: RequestInit) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(PNG_BYTES.slice(0, 4));
            init?.signal?.addEventListener("abort", () => {
              controller.error(init.signal?.reason ?? new Error("aborted"));
            });
          },
        });
        return new Response(stream, { status: 200 });
      }),
    );

    const err = await fetchSourceImage("https://cdn.example.com/stalled.png", {
      redirect: "error",
      timeoutMs: 25,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(SourceFetchError);
    expect(err).toBeInstanceOf(MediaMcpError);
    expect((err as MediaMcpError).status).toBeUndefined();
    expect(String(err)).toContain("Failed to fetch source image https://cdn.example.com:");
  });

  it("reads a multi-chunk PNG stream cleanly", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(PNG_BYTES.slice(0, 5));
        controller.enqueue(PNG_BYTES.slice(5));
        controller.close();
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(stream, { status: 200 })));

    const result = await fetchSourceImage("https://cdn.example.com/ok.png", { redirect: "error" });
    expect(result.mime).toBe("image/png");
    expect(result.bytes).toEqual(PNG_BYTES);
  });
});

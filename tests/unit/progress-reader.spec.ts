import { describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { startProgressReader } from "../../src/routes/slicing/slicing.service";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// bambuddy#3805: a slicer that never opens the progress FIFO (Bambu Studio on
// macOS ignores --pipe; any slicer that exits early) left the reader's open()
// blocked in a libuv worker thread. Four of them took the whole pool, and every
// fs call -- /health, uploads, cleanup -- hung until the sidecar restarted.
describe("progress reader", () => {
  it("frees its worker thread when the slicer never opens the FIFO", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "progress-reader-"));
    try {
      // One more than libuv's default pool of four.
      for (let i = 0; i < 5; i++) {
        const fifo = path.join(dir, `progress${i}.fifo`);
        execFileSync("mkfifo", [fifo]);
        const reader = startProgressReader(fifo, `req${i}`);
        await sleep(100); // let the blocking open() reach a worker thread
        reader.close();
        const answer = await Promise.race([
          fs.access(dir).then(() => "answered"),
          sleep(2000).then(() => "hung"),
        ]);
        expect(answer, `fs call after slice ${i + 1}`).toBe("answered");
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 20000);

  it("closes quietly when nothing is waiting on the FIFO", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "progress-reader-"));
    try {
      const fifo = path.join(dir, "progress.fifo");
      execFileSync("mkfifo", [fifo]);
      const reader = startProgressReader(fifo, "twice");
      await sleep(50);
      reader.close();
      // The reader is released now: opening the write end again finds no
      // reader (ENXIO), which must not throw.
      expect(() => reader.close()).not.toThrow();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

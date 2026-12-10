import assert from "node:assert/strict";
import { PassThrough, Readable, Writable } from "node:stream";
import { test } from "node:test";

import {
  createGcsBackupStore,
  type GcsBackupBucket,
  type GcsBackupFile,
  isBackupBucketTheAppBucket,
  readGcsBackupSettings,
} from "./backup-gcs.ts";

type StoredObject = { body: Buffer; contentType: string; updated: string };

type FakeOptions = {
  /** Names a page holds; the rest go on the next page. */
  pageSize?: number;
  /** Makes every write stream fail part way. */
  failWrites?: boolean;
  /** Makes getMetadata fail with this code. */
  metadataErrorCode?: number;
};

function notFound(): Error {
  return Object.assign(new Error("No such object"), { code: 404 });
}

function createFakeBucket(options: FakeOptions = {}) {
  const objects = new Map<string, StoredObject>();
  const deleted: string[] = [];
  const queries: Parameters<GcsBackupBucket["getFiles"]>[0][] = [];

  function file(name: string): GcsBackupFile {
    return {
      createReadStream() {
        const stored = objects.get(name);

        if (!stored) {
          throw notFound();
        }

        return Readable.from([stored.body]);
      },
      createWriteStream({ contentType }) {
        if (options.failWrites) {
          const failing = new PassThrough();

          failing.once("data", () => {
            failing.destroy(new Error("write failed"));
          });

          return failing;
        }

        const chunks: Buffer[] = [];

        return new Writable({
          final(callback) {
            objects.set(name, {
              body: Buffer.concat(chunks),
              contentType,
              updated: "2026-12-01T00:00:00.000Z",
            });
            callback();
          },
          write(chunk: Buffer, _encoding, callback) {
            chunks.push(Buffer.from(chunk));
            callback();
          },
        });
      },
      async delete({ ignoreNotFound }) {
        if (!objects.delete(name) && !ignoreNotFound) {
          throw notFound();
        }

        deleted.push(name);
      },
      async getMetadata() {
        if (options.metadataErrorCode) {
          throw Object.assign(new Error("metadata failed"), {
            code: options.metadataErrorCode,
          });
        }

        const stored = objects.get(name);

        if (!stored) {
          throw notFound();
        }

        return [{ contentType: stored.contentType || undefined }];
      },
      async save(data, { contentType }) {
        objects.set(name, {
          body: Buffer.from(data),
          contentType,
          updated: "2026-12-01T00:00:00.000Z",
        });
      },
    };
  }

  const bucket: GcsBackupBucket = {
    file,
    async getFiles(query) {
      queries.push(query);

      const names = [...objects.keys()]
        .filter((name) => !query.prefix || name.startsWith(query.prefix))
        .sort();
      const pageSize = options.pageSize ?? query.maxResults;
      const start = query.pageToken ? Number(query.pageToken) : 0;
      const page = names.slice(start, start + pageSize);
      const nextStart = start + pageSize;

      return [
        page.map((name) => {
          const stored = objects.get(name) as StoredObject;

          return {
            metadata: {
              size: String(stored.body.byteLength),
              updated: stored.updated,
            },
            name,
          };
        }),
        nextStart < names.length ? { pageToken: String(nextStart) } : null,
      ];
    },
  };

  return { bucket, deleted, objects, queries };
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  return Buffer.from(await new Response(stream).arrayBuffer()).toString("utf8");
}

test("listing walks every page and reports each object's size and time", async () => {
  const fake = createFakeBucket({ pageSize: 2 });
  const store = createGcsBackupStore("backups", { bucket: fake.bucket });

  for (const name of ["files/a.pdf", "files/b.pdf", "files/c.pdf"]) {
    await store.put(name, "x".repeat(name.length), {
      contentType: "application/pdf",
    });
  }
  await store.put("database/2026-12-01.ndjson.gz", "db", {
    contentType: "application/gzip",
  });

  const first = await store.list({ prefix: "files/" });

  assert.deepEqual(
    first.blobs.map((blob) => blob.pathname),
    ["files/a.pdf", "files/b.pdf"],
  );
  assert.equal(first.hasMore, true);
  assert.ok(first.cursor);
  assert.equal(first.blobs[0]?.size, "files/a.pdf".length);
  assert.equal(
    first.blobs[0]?.uploadedAt.toISOString(),
    "2026-12-01T00:00:00.000Z",
  );

  const second = await store.list({ cursor: first.cursor, prefix: "files/" });

  assert.deepEqual(
    second.blobs.map((blob) => blob.pathname),
    ["files/c.pdf"],
  );
  assert.equal(second.hasMore, false);
  assert.equal(second.cursor, undefined);

  // One page at a time, never the SDK's own paging, which would read the
  // whole bucket into memory.
  assert.ok(fake.queries.every((query) => query.autoPaginate === false));
  assert.equal(fake.queries[1]?.pageToken, first.cursor);
});

test("streamed writes arrive whole, from a web stream or a Node stream", async () => {
  const fake = createFakeBucket();
  const store = createGcsBackupStore("backups", { bucket: fake.bucket });

  await store.put(
    "files/web.pdf",
    new Response("from a web stream").body as ReadableStream<Uint8Array>,
    { contentType: "application/pdf" },
  );
  await store.put("files/node.pdf", Readable.from(["from a ", "node stream"]), {
    contentType: "application/pdf",
  });
  await store.put("database/x.ndjson.gz", Buffer.from("a buffer"), {
    contentType: "application/gzip",
  });

  assert.equal(
    fake.objects.get("files/web.pdf")?.body.toString(),
    "from a web stream",
  );
  assert.equal(
    fake.objects.get("files/node.pdf")?.body.toString(),
    "from a node stream",
  );
  assert.equal(
    fake.objects.get("files/node.pdf")?.contentType,
    "application/pdf",
  );
  assert.equal(
    fake.objects.get("database/x.ndjson.gz")?.body.toString(),
    "a buffer",
  );
});

test("a streamed write that fails is a failure, not a finished copy", async () => {
  const fake = createFakeBucket({ failWrites: true });
  const store = createGcsBackupStore("backups", { bucket: fake.bucket });

  await assert.rejects(
    store.put("files/a.pdf", Readable.from([Buffer.from("data")]), {
      contentType: "application/pdf",
    }),
    /write failed/,
  );
  assert.equal(fake.objects.has("files/a.pdf"), false);
});

test("a source stream that fails part way fails the write", async () => {
  const fake = createFakeBucket();
  const store = createGcsBackupStore("backups", { bucket: fake.bucket });
  const source = new Readable({
    read() {
      this.destroy(new Error("source broke"));
    },
  });

  await assert.rejects(
    store.put("files/a.pdf", source, { contentType: "application/pdf" }),
    /source broke/,
  );
  assert.equal(fake.objects.has("files/a.pdf"), false);
});

test("reading a missing object is null; other read failures are errors", async () => {
  const fake = createFakeBucket();
  const store = createGcsBackupStore("backups", { bucket: fake.bucket });

  assert.equal(await store.get("database/missing.ndjson.gz"), null);

  await store.put("files/a.pdf", "contents", { contentType: "" });
  const found = await store.get("files/a.pdf");

  assert.ok(found);
  assert.equal(found.contentType, "application/octet-stream");
  assert.equal(await readAll(found.stream), "contents");

  const failing = createGcsBackupStore("backups", {
    bucket: createFakeBucket({ metadataErrorCode: 403 }).bucket,
  });

  await assert.rejects(failing.get("files/a.pdf"), /metadata failed/);
});

test("deleting ignores objects that are already gone", async () => {
  const fake = createFakeBucket();
  const store = createGcsBackupStore("backups", { bucket: fake.bucket });

  await store.put("files/a.pdf", "a", { contentType: "application/pdf" });
  await store.delete(["files/a.pdf", "files/never-there.pdf"]);

  assert.equal(fake.objects.size, 0);
  assert.deepEqual(fake.deleted.sort(), [
    "files/a.pdf",
    "files/never-there.pdf",
  ]);
});

test("backups are off until BACKUP_GCS_BUCKET is set", () => {
  assert.equal(readGcsBackupSettings({}), null);
  assert.equal(readGcsBackupSettings({ BACKUP_GCS_BUCKET: "  " }), null);
  assert.deepEqual(readGcsBackupSettings({ BACKUP_GCS_BUCKET: "backups" }), {
    bucket: "backups",
    keepDays: 30,
  });
  assert.deepEqual(
    readGcsBackupSettings({
      BACKUP_GCS_BUCKET: "backups",
      BACKUP_KEEP_DAYS: "7",
    }),
    { bucket: "backups", keepDays: 7 },
  );
});

test("a backup bucket that is the app's own bucket is caught", () => {
  const settings = { bucket: "signudoc-files", keepDays: 30 };

  assert.equal(
    isBackupBucketTheAppBucket(settings, { GCS_BUCKET: "signudoc-files" }),
    true,
  );
  assert.equal(
    isBackupBucketTheAppBucket(settings, { GCS_BUCKET: " signudoc-files " }),
    true,
  );
  assert.equal(
    isBackupBucketTheAppBucket(settings, { GCS_BUCKET: "signudoc-other" }),
    false,
  );
});

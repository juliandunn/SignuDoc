import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { type BackupStore, readKeepDays } from "./backup.ts";
import { readEnv, type EnvSource } from "./utils/env.ts";

// The backup (src/lib/backup.ts) on Google Cloud Storage: the app's bucket
// is copied to a second bucket, which should live in another project so that
// deleting the install's project does not take the backup with it.
// BACKUP_GCS_BUCKET names it; the backup is off until that is set.
//
// The Google Cloud SDK is loaded on first use, so installs on other storage
// never load it.

export type GcsBackupSettings = { bucket: string; keepDays: number };

/** The GCS backup settings, or null when backups are not set up. */
export function readGcsBackupSettings(
  env: EnvSource = process.env,
): GcsBackupSettings | null {
  const bucket = readEnv(env, "BACKUP_GCS_BUCKET");

  return bucket ? { bucket, keepDays: readKeepDays(env) } : null;
}

/**
 * True when the backup bucket is the app's own. A backup there would not
 * survive what it is for, and would copy itself every night.
 */
export function isBackupBucketTheAppBucket(
  settings: GcsBackupSettings,
  env: EnvSource = process.env,
): boolean {
  return settings.bucket === readEnv(env, "GCS_BUCKET");
}

function isNotFound(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 404;
}

/** The part of a GCS file the backup uses. Replaced by a fake in tests. */
export type GcsBackupFile = {
  createReadStream(): NodeJS.ReadableStream;
  createWriteStream(options: {
    contentType: string;
    resumable: false;
  }): NodeJS.WritableStream;
  delete(options: { ignoreNotFound: boolean }): Promise<unknown>;
  getMetadata(): Promise<[{ contentType?: string }, ...unknown[]]>;
  save(
    data: Buffer | string,
    options: { contentType: string; resumable: false },
  ): Promise<unknown>;
};

/** The part of a GCS bucket the backup uses. Replaced by a fake in tests. */
export type GcsBackupBucket = {
  file(name: string): GcsBackupFile;
  getFiles(query: {
    autoPaginate: false;
    maxResults: number;
    pageToken?: string;
    prefix?: string;
  }): Promise<
    [
      {
        metadata: { size?: number | string; updated?: string };
        name: string;
      }[],
      unknown,
      ...unknown[],
    ]
  >;
};

async function openBucket(bucketName: string): Promise<GcsBackupBucket> {
  const { Storage } = await import("@google-cloud/storage");

  return new Storage().bucket(bucketName);
}

/** A private GCS bucket as a backup store: the app's, or the backup's. */
export function createGcsBackupStore(
  bucketName: string,
  { bucket }: { bucket?: GcsBackupBucket } = {},
): BackupStore {
  let opened: Promise<GcsBackupBucket> | undefined;

  function getBucket(): Promise<GcsBackupBucket> {
    opened ??= bucket ? Promise.resolve(bucket) : openBucket(bucketName);

    return opened;
  }

  return {
    async delete(pathnames) {
      const resolved = await getBucket();

      await Promise.all(
        pathnames.map((pathname) =>
          resolved.file(pathname).delete({ ignoreNotFound: true }),
        ),
      );
    },
    async get(pathname) {
      const file = (await getBucket()).file(pathname);

      try {
        const [metadata] = await file.getMetadata();

        return {
          contentType: metadata.contentType ?? "application/octet-stream",
          stream: Readable.toWeb(
            file.createReadStream() as Readable,
          ) as ReadableStream<Uint8Array>,
        };
      } catch (error) {
        if (isNotFound(error)) {
          return null;
        }

        throw error;
      }
    },
    async list({ cursor, prefix }) {
      const [files, next] = await (
        await getBucket()
      ).getFiles({
        autoPaginate: false,
        maxResults: 1000,
        pageToken: cursor,
        prefix,
      });
      const pageToken = (next as { pageToken?: string } | null)?.pageToken;

      return {
        blobs: files.map((file) => ({
          pathname: file.name,
          size: Number(file.metadata.size ?? 0),
          uploadedAt: new Date(file.metadata.updated ?? 0),
        })),
        cursor: pageToken,
        hasMore: Boolean(pageToken),
      };
    },
    async put(pathname, body, { contentType }) {
      const file = (await getBucket()).file(pathname);

      if (typeof body === "string" || Buffer.isBuffer(body)) {
        await file.save(body, { contentType, resumable: false });
        return;
      }

      const source =
        body instanceof Readable
          ? body
          : Readable.fromWeb(body as import("node:stream/web").ReadableStream);

      await pipeline(
        source,
        file.createWriteStream({ contentType, resumable: false }),
      );
    },
  };
}

import {
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

// toybaco_source_archive_offer_v1: the corresponding source of the running build, for every user (no sign-in).
// The publisher stores `git archive` of the exact commit (no history) at postiz/<commit>.tar.gz before it builds
// the image, and the image carries that commit as NEXT_PUBLIC_VERSION. Nothing here comes from the request.
export const TOYBACO_SOURCE_ARCHIVE_TTL_SECONDS = 300;
const REVISION = /^[0-9a-f]{40}$/;
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION = 'ap-northeast-1';

type ToybacoSourceEnv = Record<string, string | undefined>;

let sharedClient: S3Client | undefined;

export function toybacoSourceArchiveTarget(env: ToybacoSourceEnv) {
  const revision = env.NEXT_PUBLIC_VERSION || '';
  const bucket = env.TOYBACO_SOURCE_ARCHIVE_BUCKET || '';
  if (!REVISION.test(revision) || !BUCKET.test(bucket)) {
    return null;
  }
  return {
    bucket,
    key: `postiz/${revision}.tar.gz`,
    filename: `postiz-${revision}.tar.gz`,
  };
}

// A short-lived download URL of the archive, or null when this build has no archive to offer.
export async function toybacoSourceArchiveUrl(
  env: ToybacoSourceEnv = process.env,
  client?: S3Client
): Promise<string | null> {
  const target = toybacoSourceArchiveTarget(env);
  if (!target) {
    return null;
  }
  if (!client) {
    if (!sharedClient) {
      sharedClient = new S3Client({ region: REGION });
    }
    client = sharedClient;
  }
  try {
    await client.send(
      new HeadObjectCommand({ Bucket: target.bucket, Key: target.key })
    );
    return await getSignedUrl(
      client,
      new GetObjectCommand({
        Bucket: target.bucket,
        Key: target.key,
        ResponseContentDisposition: `attachment; filename="${target.filename}"`,
        ResponseContentType: 'application/gzip',
        ResponseCacheControl: 'no-store',
      }),
      { expiresIn: TOYBACO_SOURCE_ARCHIVE_TTL_SECONDS }
    );
  } catch {
    return null;
  }
}

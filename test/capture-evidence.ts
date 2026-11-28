/**
 * Safe capture-evidence writer (test-only; never published).
 *
 * The artifact carries only tool names/counts plus runtime metadata. Writing
 * is exclusive (`wx`/`O_CREAT|O_EXCL`, mode 0600): an existing regular file or
 * symlink is never truncated, followed, or replaced. Newly created parent
 * directories are private (0700); an existing parent is left as-is.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface CaptureEvidenceRecord {
  readonly toolNames: readonly string[];
  readonly toolCount: number;
}

export interface CaptureEvidenceInput {
  readonly invalidCount: number;
  readonly records: ReadonlyArray<CaptureEvidenceRecord>;
}

export interface CaptureEvidenceOptions {
  readonly path: string;
  readonly input: CaptureEvidenceInput;
  readonly now?: Date;
  readonly nodeVersion?: string;
  readonly platform?: string;
}

export async function writeCaptureEvidence(options: CaptureEvidenceOptions): Promise<void> {
  const evidence = {
    schema: "opencode-zcode.capture.v1",
    generatedAt: (options.now ?? new Date()).toISOString(),
    node: options.nodeVersion ?? process.version,
    platform: options.platform ?? process.platform,
    invalidCount: options.input.invalidCount,
    records: options.input.records.map((record) => ({
      toolNames: [...record.toolNames],
      toolCount: record.toolCount,
    })),
  };
  await mkdir(dirname(options.path), { recursive: true, mode: 0o700 });
  await writeFile(options.path, `${JSON.stringify(evidence, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
  });
}

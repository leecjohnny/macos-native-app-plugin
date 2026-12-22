import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HelperRunner } from "./export.ts";

export type OrganizeBatchSpec = {
  root_folder: string;
  trip_folder: string;
  album_renames?: Array<{ from: string; to: string }>;
  imports?: Array<{ path: string; album: string }>;
  adoptions?: Array<{ id: string; album: string }>;
};

export type OrganizeBatchResult = {
  ok: boolean;
  imported: Array<{ path: string; id: string; album: string }>;
  adopted: Array<{ id: string; album: string }>;
  renamed: Array<{ from: string; to: string }>;
  error: string | null;
};

export type MetadataBatchItem = {
  id: string;
  title?: string | null;
  description?: string | null;
  keywords?: string[];
};

export type SetMediaResult = {
  ok: boolean;
  updated: number;
  skipped: number;
};

export type OsaRunner = (scriptPath: string, args: string[]) => Promise<string>;

export async function runOsaScript(
  scriptPath: string,
  args: string[],
): Promise<string> {
  const proc = Bun.spawn(["osascript", scriptPath, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw Error(
      `Photos AppleScript failed (exit ${exitCode}): ${stderr.trim()}`,
    );
  }
  return stdout.trim();
}

const SET_METADATA_SCRIPT = join(
  import.meta.dir,
  "../osa/set-metadata.applescript",
);

export async function organizeMedia(
  spec: OrganizeBatchSpec,
  runHelper: HelperRunner,
): Promise<OrganizeBatchResult> {
  const dir = await mkdtemp(join(tmpdir(), "photos-organize-"));
  const specPath = join(dir, "spec.json");
  try {
    await writeFile(
      specPath,
      JSON.stringify({
        rootFolder: spec.root_folder,
        tripFolder: spec.trip_folder,
        albumRenames: spec.album_renames ?? [],
        imports: spec.imports ?? [],
        adoptions: spec.adoptions ?? [],
      }),
      "utf8",
    );
    const raw = await runHelper(["organize", "--spec", specPath]);
    return {
      ok: Boolean(raw.ok),
      imported: Array.isArray(raw.imported)
        ? (raw.imported as Array<{ path: string; id: string; album: string }>)
        : [],
      adopted: Array.isArray(raw.adopted)
        ? (raw.adopted as Array<{ id: string; album: string }>)
        : [],
      renamed: Array.isArray(raw.renamed)
        ? (raw.renamed as Array<{ from: string; to: string }>)
        : [],
      error: typeof raw.error === "string" ? raw.error : null,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function setMediaMetadata(
  items: MetadataBatchItem[],
  osa: OsaRunner = runOsaScript,
): Promise<SetMediaResult> {
  if (items.length === 0) {
    return { ok: true, updated: 0, skipped: 0 };
  }
  const dir = await mkdtemp(join(tmpdir(), "photos-meta-"));
  const specPath = join(dir, "meta.json");
  try {
    await writeFile(specPath, JSON.stringify(items), "utf8");
    const out = await osa(SET_METADATA_SCRIPT, [specPath]);
    const [updatedStr, skippedStr] = out.split(",");
    return {
      ok: true,
      updated: Number.parseInt(updatedStr ?? "0", 10) || 0,
      skipped: Number.parseInt(skippedStr ?? "0", 10) || 0,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

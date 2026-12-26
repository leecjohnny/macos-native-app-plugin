import {
  arr,
  compile,
  nullable,
  obj,
  opt,
  str,
  type Static,
} from "@earendil-works/pi-schema";
import {
  osascriptRunner,
  type OsaRunner,
} from "@macos-native-app/core/runners/osa";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HelperRunner } from "./export.ts";

export const organizeBatchSpecSchema = obj({
  root_folder: str({ minLength: 1 }),
  trip_folder: str({ minLength: 1 }),
  from_trip_folder: opt(str({ minLength: 1 })),
  album_renames: opt(
    arr(
      obj({
        from: str({ minLength: 1 }),
        to: str({ minLength: 1 }),
      }),
    ),
  ),
  imports: opt(
    arr(
      obj({
        path: str({ minLength: 1 }),
        album: str({ minLength: 1 }),
      }),
    ),
  ),
  adoptions: opt(
    arr(
      obj({
        id: str({ minLength: 1 }),
        album: str({ minLength: 1 }),
      }),
    ),
  ),
  removals: opt(
    arr(
      obj({
        id: str({ minLength: 1 }),
        album: str({ minLength: 1 }),
      }),
    ),
  ),
});
export type OrganizeBatchSpec = Static<typeof organizeBatchSpecSchema>;

export const metadataBatchItemSchema = obj({
  id: str({ minLength: 1 }),
  title: opt(nullable(str())),
  description: opt(nullable(str())),
  keywords: opt(arr(str())),
});
export const metadataBatchItemsSchema = arr(metadataBatchItemSchema);
export type MetadataBatchItem = Static<typeof metadataBatchItemSchema>;

const parseOrganizeSpec = compile(organizeBatchSpecSchema);
const parseMetadataItems = compile(metadataBatchItemsSchema);

export type OrganizeBatchResult = {
  ok: boolean;
  imported: Array<{ path: string; id: string; album: string }>;
  adopted: Array<{ id: string; album: string }>;
  renamed: Array<{ from: string; to: string }>;
  error: string | null;
};

export type SetMediaResult = {
  ok: boolean;
  updated: number;
  skipped: number;
};

export type DeleteMediaResult = {
  ok: boolean;
  deleted: string[];
  error: string | null;
};

export type { OsaRunner };
export { osascriptRunner };

export function parseOrganizeBatchSpecJson(rawJson: string): OrganizeBatchSpec {
  let raw: unknown;
  try {
    raw = JSON.parse(rawJson);
  } catch (e) {
    throw Error(
      `Invalid spec_json: ${e instanceof Error ? e.message : String(e)}`,
      { cause: e },
    );
  }
  const parsed = parseOrganizeSpec.validate(raw);
  if (!parsed.ok) {
    throw Error(
      `Invalid organize_media spec: ${JSON.stringify(parseOrganizeSpec.errors(raw))}`,
    );
  }
  return parsed.value;
}

export function parseMetadataBatchItemsJson(
  rawJson: string,
): MetadataBatchItem[] {
  let raw: unknown;
  try {
    raw = JSON.parse(rawJson);
  } catch (e) {
    throw Error(
      `Invalid items_json: ${e instanceof Error ? e.message : String(e)}`,
      { cause: e },
    );
  }
  const parsed = parseMetadataItems.validate(raw);
  if (!parsed.ok) {
    throw Error(
      `Invalid set_media items: ${JSON.stringify(parseMetadataItems.errors(raw))}`,
    );
  }
  return parsed.value;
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
        fromTripFolder: spec.from_trip_folder ?? spec.trip_folder,
        albumRenames: spec.album_renames ?? [],
        imports: spec.imports ?? [],
        adoptions: spec.adoptions ?? [],
        removals: spec.removals ?? [],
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
  osa: OsaRunner = osascriptRunner,
): Promise<SetMediaResult> {
  if (items.length === 0) {
    return { ok: true, updated: 0, skipped: 0 };
  }
  const dir = await mkdtemp(join(tmpdir(), "photos-meta-"));
  const specPath = join(dir, "meta.json");
  try {
    await writeFile(specPath, JSON.stringify(items), "utf8");
    const out = (await osa(SET_METADATA_SCRIPT, [specPath])).trim();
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

export async function deleteMedia(
  ids: readonly string[],
  runHelper: HelperRunner,
): Promise<DeleteMediaResult> {
  if (ids.length === 0) {
    return { ok: true, deleted: [], error: null };
  }
  const dir = await mkdtemp(join(tmpdir(), "photos-delete-"));
  const specPath = join(dir, "delete.json");
  try {
    await writeFile(specPath, JSON.stringify({ ids: [...ids] }), "utf8");
    const raw = await runHelper(["delete", "--spec", specPath]);
    if (typeof raw.ok !== "boolean") {
      throw Error("Malformed photos-helper delete response: missing ok flag");
    }
    if (!raw.ok) {
      return {
        ok: false,
        deleted: [],
        error:
          typeof raw.error === "string"
            ? raw.error
            : "Photos delete helper failed",
      };
    }
    if (
      !Array.isArray(raw.deleted) ||
      !raw.deleted.every((id) => typeof id === "string")
    ) {
      throw Error(
        "Malformed photos-helper delete response: invalid deleted list",
      );
    }
    return {
      ok: true,
      deleted: raw.deleted as string[],
      error: null,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

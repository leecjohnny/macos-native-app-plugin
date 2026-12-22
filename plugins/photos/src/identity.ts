import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { resolvePhotosRelations } from "./schema.ts";

const CORE_DATA_EPOCH_OFFSET_S = 978_307_200;

export type LookupMediaInput = {
  filenames?: string[];
  sizes?: number[];
  ids?: string[];
  videos_only?: boolean;
};

export type LookedUpAsset = {
  id: string;
  uuid: string;
  original_filename: string;
  stored_filename: string;
  size_bytes: number;
  duration: number;
  created_at: number | null;
  tz_offset: number;
  kind: number;
  albums: string[];
  local_original_path: string | null;
  local_available: boolean;
  remote_available: boolean;
  is_referenced: boolean;
  has_managed_original: boolean;
};

type RawLookupRow = {
  pk: number;
  uuid: string;
  original_filename: string | null;
  stored_filename: string | null;
  attr_size: number | null;
  res_size: number | null;
  duration: number | null;
  created_raw: number | null;
  tz_offset: number | null;
  kind: number | null;
  local_avail: number | null;
  remote_avail: number | null;
  has_bookmark: number | null;
  store_class: number | null;
};

type RawAlbumRow = {
  pk: number;
  title: string | null;
};

export function lookupMedia(
  root: string,
  input: LookupMediaInput,
): { assets: LookedUpAsset[] } {
  const dbPath = join(root, "database", "Photos.sqlite");
  if (!existsSync(dbPath)) {
    throw Error("Photos database not found at " + dbPath);
  }
  const db = new Database(dbPath, { readonly: true });
  try {
    const relations = resolvePhotosRelations(db);
    const attrCols = new Set(
      db
        .query<{ name: string }, []>(
          "pragma table_info(ZADDITIONALASSETATTRIBUTES)",
        )
        .all()
        .map((c) => c.name),
    );
    const resCols = new Set(
      db
        .query<{ name: string }, []>("pragma table_info(ZINTERNALRESOURCE)")
        .all()
        .map((c) => c.name),
    );
    const hasAttrOrigSize = attrCols.has("ZORIGINALFILESIZE");
    const hasBookmark = resCols.has("ZFILESYSTEMBOOKMARK");
    const hasStoreClass = resCols.has("ZDATASTORECLASSID");

    const clauses: string[] = [
      "a.ZTRASHEDSTATE = 0",
      "a.ZVISIBILITYSTATE = 0",
      "a.ZHIDDEN = 0",
      "a.ZUUID IS NOT NULL",
    ];
    if (input.videos_only) {
      clauses.push("a.ZKIND = 1");
    }

    const matchDisjuncts: string[] = [];
    const params: (string | number)[] = [];

    const filenames = [
      ...new Set(
        (input.filenames ?? [])
          .map((f) => f.trim().toLowerCase())
          .filter(Boolean),
      ),
    ];
    if (filenames.length > 0) {
      const qs = filenames.map(() => "?").join(",");
      matchDisjuncts.push(
        `lower(coalesce(aa.ZORIGINALFILENAME, a.ZFILENAME)) in (${qs})`,
      );
      params.push(...filenames);
    }

    const sizes = [
      ...new Set(
        (input.sizes ?? []).filter((n) => Number.isSafeInteger(n) && n > 0),
      ),
    ];
    if (sizes.length > 0) {
      const qs = sizes.map(() => "?").join(",");
      if (hasAttrOrigSize) {
        matchDisjuncts.push(
          `(aa.ZORIGINALFILESIZE in (${qs}) or r.ZDATALENGTH in (${qs}))`,
        );
        params.push(...sizes, ...sizes);
      } else {
        matchDisjuncts.push(`r.ZDATALENGTH in (${qs})`);
        params.push(...sizes);
      }
    }

    const uuids = [
      ...new Set(
        (input.ids ?? [])
          .map((id) => id.trim().replace(/\/L0\/001$/, ""))
          .filter(Boolean),
      ),
    ];
    if (uuids.length > 0) {
      const qs = uuids.map(() => "?").join(",");
      matchDisjuncts.push(`a.ZUUID in (${qs})`);
      params.push(...uuids);
    }

    if (matchDisjuncts.length > 0) {
      clauses.push(`(${matchDisjuncts.join(" or ")})`);
    }

    const attrSizeExpr = hasAttrOrigSize ? "aa.ZORIGINALFILESIZE" : "null";
    const bookmarkExpr = hasBookmark
      ? "max(case when r.ZFILESYSTEMBOOKMARK is not null then 1 else 0 end)"
      : "0";
    const storeClassExpr = hasStoreClass
      ? "max(coalesce(r.ZDATASTORECLASSID, 0))"
      : "0";

    const rows = db
      .query<RawLookupRow, (string | number)[]>(
        `
        select
          a.Z_PK as pk,
          a.ZUUID as uuid,
          aa.ZORIGINALFILENAME as original_filename,
          a.ZFILENAME as stored_filename,
          ${attrSizeExpr} as attr_size,
          max(r.ZDATALENGTH) as res_size,
          a.ZDURATION as duration,
          a.ZDATECREATED as created_raw,
          coalesce(aa.ZTIMEZONEOFFSET, 0) as tz_offset,
          a.ZKIND as kind,
          max(case when r.ZLOCALAVAILABILITY = 1 then 1 else 0 end) as local_avail,
          max(case when r.ZREMOTEAVAILABILITY = 1 then 1 else 0 end) as remote_avail,
          ${bookmarkExpr} as has_bookmark,
          ${storeClassExpr} as store_class
        from ZASSET a
        left join ZADDITIONALASSETATTRIBUTES aa on aa.Z_PK = a.ZADDITIONALATTRIBUTES
        left join ZINTERNALRESOURCE r
          on r.ZASSET = a.Z_PK
          and r.ZRESOURCETYPE in (0, 1)
          and r.ZVERSION = 0
          and r.ZRECIPEID = 0
          and r.ZDATASTORESUBTYPE = 1
        where ${clauses.join(" and ")}
        group by a.Z_PK
        order by a.ZDATECREATED asc, a.ZUUID asc
        `,
      )
      .all(...params);

    if (rows.length === 0) {
      return { assets: [] };
    }

    const pks = rows.map((r) => r.pk);
    const pkPlaceholders = pks.map(() => "?").join(",");
    const albumRows = db
      .query<RawAlbumRow, number[]>(
        `
        select
          j."${relations.members.c}" as pk,
          g.ZTITLE as title
        from "${relations.albums.t}" j
        join ZGENERICALBUM g on g.Z_PK = j."${relations.albums.c}"
        where j."${relations.members.c}" in (${pkPlaceholders})
          and g.ZTRASHEDSTATE = 0
          and g.ZKIND = 2
          and g.ZTITLE is not null
        `,
      )
      .all(...pks);

    const albumsByPk = new Map<number, string[]>();
    for (const row of albumRows) {
      if (!row.title) continue;
      const list = albumsByPk.get(row.pk);
      if (list) list.push(row.title);
      else albumsByPk.set(row.pk, [row.title]);
    }

    const assets: LookedUpAsset[] = rows.map((row) => {
      const storedFilename = row.stored_filename ?? "";
      const isReferenced = row.has_bookmark === 1 || row.store_class === 3;
      const localAvailable = row.local_avail === 1 && !isReferenced;
      const remoteAvailable = row.remote_avail === 1 && !isReferenced;
      let localOriginalPath: string | null = null;
      if (localAvailable && storedFilename && row.uuid.length > 0) {
        const candidate = join(
          root,
          "originals",
          row.uuid[0]!,
          basename(storedFilename),
        );
        if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
          localOriginalPath = candidate;
        }
      }
      const createdAt =
        row.created_raw !== null
          ? Math.round(row.created_raw + CORE_DATA_EPOCH_OFFSET_S)
          : null;
      const albums = [...new Set(albumsByPk.get(row.pk) ?? [])].toSorted();
      return {
        id: `${row.uuid}/L0/001`,
        uuid: row.uuid,
        original_filename: row.original_filename ?? storedFilename,
        stored_filename: storedFilename,
        size_bytes: Number(row.attr_size ?? row.res_size ?? 0),
        duration: Number(row.duration ?? 0),
        created_at: createdAt,
        tz_offset: Number(row.tz_offset ?? 0),
        kind: Number(row.kind ?? 0),
        albums,
        local_original_path: localOriginalPath,
        local_available: localAvailable,
        remote_available: remoteAvailable,
        is_referenced: isReferenced,
        has_managed_original:
          !isReferenced && (localOriginalPath !== null || remoteAvailable),
      };
    });

    return { assets };
  } finally {
    db.close();
  }
}

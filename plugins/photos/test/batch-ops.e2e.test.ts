import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callTool, createContext } from "../src/tools.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

function createFixtureLibrary() {
  const root = mkdtempSync(join(tmpdir(), "photos-batch-test-"));
  tempDirs.push(root);
  mkdirSync(join(root, "database"), { recursive: true });
  mkdirSync(join(root, "originals", "A"), { recursive: true });
  const schema = readFileSync(join(import.meta.dir, "schema.sql"), "utf8");
  const db = new Database(join(root, "database", "Photos.sqlite"));
  db.exec(schema);
  db.exec(`
    alter table ZADDITIONALASSETATTRIBUTES add column ZORIGINALFILESIZE INTEGER;
    alter table ZINTERNALRESOURCE add column ZFILESYSTEMBOOKMARK BLOB;
    alter table ZINTERNALRESOURCE add column ZDATASTORECLASSID INTEGER;
    insert into Z_PRIMARYKEY values (12, 'Asset', 0, 100);
    insert into Z_PRIMARYKEY values (82, 'Album', 0, 100);
    insert into Z_PRIMARYKEY values (7, 'AdditionalAssetAttributes', 0, 100);
    insert into Z_PRIMARYKEY values (92, 'Keyword', 0, 100);
    insert into ZGENERICALBUM (Z_PK, Z_ENT, ZKIND, ZTRASHEDSTATE, ZTITLE, ZUUID)
      values (1, 82, 2, 0, '2026-12-22 · Stop 01', 'ALB-1');
    insert into ZASSET (Z_PK, Z_ENT, ZTRASHEDSTATE, ZVISIBILITYSTATE, ZHIDDEN, ZKIND, ZDATECREATED, ZDURATION, ZFILENAME, ZUUID, ZADDITIONALATTRIBUTES)
      values (10, 12, 0, 0, 0, 1, 819600000, 16.5, 'A111.mov', 'A111-MANAGED', 100);
    insert into ZADDITIONALASSETATTRIBUTES (Z_PK, Z_ENT, ZTIMEZONEOFFSET, ZASSET, ZORIGINALFILENAME, ZORIGINALFILESIZE)
      values (100, 7, 28800, 10, 'A001_12220953_C017.mov', 172880359);
    insert into ZINTERNALRESOURCE (Z_PK, Z_ENT, ZDATALENGTH, ZDATASTORESUBTYPE, ZLOCALAVAILABILITY, ZRECIPEID, ZREMOTEAVAILABILITY, ZRESOURCETYPE, ZTRASHEDSTATE, ZVERSION, ZASSET, ZFILESYSTEMBOOKMARK, ZDATASTORECLASSID)
      values (1, 1, 172880359, 1, 1, 0, 1, 1, 0, 0, 10, null, 0);
    insert into Z_82ASSETS (Z_82ALBUMS, Z_12ASSETS, Z_FOK_12ASSETS) values (1, 10, 1);

    insert into ZASSET (Z_PK, Z_ENT, ZTRASHEDSTATE, ZVISIBILITYSTATE, ZHIDDEN, ZKIND, ZDATECREATED, ZDURATION, ZFILENAME, ZUUID, ZADDITIONALATTRIBUTES)
      values (11, 12, 0, 0, 0, 1, 819600100, 10.0, 'B222.mov', 'B222-REFERENCED', 101);
    insert into ZADDITIONALASSETATTRIBUTES (Z_PK, Z_ENT, ZTIMEZONEOFFSET, ZASSET, ZORIGINALFILENAME, ZORIGINALFILESIZE)
      values (101, 7, 28800, 11, 'A001_12220954_C018.mov', 50000000);
    insert into ZINTERNALRESOURCE (Z_PK, Z_ENT, ZDATALENGTH, ZDATASTORESUBTYPE, ZLOCALAVAILABILITY, ZRECIPEID, ZREMOTEAVAILABILITY, ZRESOURCETYPE, ZTRASHEDSTATE, ZVERSION, ZASSET, ZFILESYSTEMBOOKMARK, ZDATASTORECLASSID)
      values (2, 1, 50000000, 1, 1, 0, -1, 1, 0, 0, 11, X'0102', 3);
  `);
  db.close();
  writeFileSync(join(root, "originals", "A", "A111.mov"), "managed-video");
  return root;
}

describe("photos batch tools", () => {
  test("lookup_media resolves managed vs referenced originals and albums without opening DuckDB", async () => {
    const root = createFixtureLibrary();
    const ctx = await createContext(root);
    try {
      const res = await callTool(
        "lookup_media",
        {
          filenames: ["A001_12220953_C017.mov", "A001_12220954_C018.mov"],
          videos_only: true,
        },
        ctx,
      );
      expect(res.isError).toBe(false);
      const assets = (res.structured?.assets ?? []) as Array<
        Record<string, unknown>
      >;
      expect(assets.length).toBe(2);
      const managed = assets.find((a) => a.uuid === "A111-MANAGED");
      expect(managed?.has_managed_original).toBe(true);
      expect(managed?.is_referenced).toBe(false);
      expect(managed?.local_original_path).toBe(
        join(root, "originals", "A", "A111.mov"),
      );
      expect(managed?.albums).toEqual(["2026-12-22 · Stop 01"]);

      const referenced = assets.find((a) => a.uuid === "B222-REFERENCED");
      expect(referenced?.is_referenced).toBe(true);
      expect(referenced?.has_managed_original).toBe(false);
      expect(referenced?.local_original_path).toBeNull();
    } finally {
      ctx.store.close();
    }
  });

  test("lookup_media fails loudly when Photos.sqlite is missing", async () => {
    const emptyRoot = mkdtempSync(join(tmpdir(), "photos-missing-"));
    tempDirs.push(emptyRoot);
    const ctx = await createContext(emptyRoot);
    try {
      const res = await callTool("lookup_media", { videos_only: true }, ctx);
      expect(res.isError).toBe(true);
      expect(res.text).toContain("Photos database not found");
    } finally {
      ctx.store.close();
    }
  });

  test("organize_media and set_media pass structured specs to PhotoKit helper and batched AppleScript", async () => {
    const root = createFixtureLibrary();
    const capturedHelperSpecs: Array<Record<string, unknown>> = [];
    const capturedOsaItems: unknown[] = [];
    const ctx = await createContext(
      root,
      undefined,
      async (args) => {
        const specIdx = args.indexOf("--spec");
        const specPath = specIdx >= 0 ? args[specIdx + 1] : undefined;
        if (specPath) {
          capturedHelperSpecs.push(
            JSON.parse(readFileSync(specPath, "utf8")) as Record<
              string,
              unknown
            >,
          );
        }
        if (args[0] === "delete") {
          return {
            ok: true,
            deleted: ["A111-MANAGED/L0/001"],
            error: null,
          };
        }
        return {
          ok: true,
          imported: [
            {
              path: "/tmp/a.mov",
              id: "NEW-1/L0/001",
              album: "2026-12-22 · Stop 01",
            },
          ],
          adopted: [
            { id: "A111-MANAGED/L0/001", album: "2026-12-22 · Stop 01" },
          ],
          renamed: [],
          error: null,
        };
      },
      async (_scriptPath, args) => {
        const metaPath = args[0];
        if (metaPath) {
          capturedOsaItems.push(JSON.parse(readFileSync(metaPath, "utf8")));
        }
        return "2,0";
      },
    );
    try {
      const orgRes = await callTool(
        "organize_media",
        {
          spec_json: JSON.stringify({
            root_folder: "Shoots",
            trip_folder: "2026-12 Taipei",
            imports: [{ path: "/tmp/a.mov", album: "2026-12-22 · Stop 01" }],
            adoptions: [
              { id: "A111-MANAGED/L0/001", album: "2026-12-22 · Stop 01" },
            ],
            removals: [
              { id: "A111-MANAGED/L0/001", album: "2026-12-22 · Old Stop" },
            ],
          }),
        },
        ctx,
      );
      expect(orgRes.isError).toBe(false);
      expect(capturedHelperSpecs[0]?.rootFolder).toBe("Shoots");
      expect(capturedHelperSpecs[0]?.removals).toEqual([
        { id: "A111-MANAGED/L0/001", album: "2026-12-22 · Old Stop" },
      ]);
      const imported = orgRes.structured?.imported;
      expect(Array.isArray(imported) ? imported.length : 0).toBe(1);

      const metaRes = await callTool(
        "set_media",
        {
          items_json: JSON.stringify([
            {
              id: "A111-MANAGED/L0/001",
              title: "Opening shot",
              keywords: ["offload:master"],
            },
          ]),
        },
        ctx,
      );
      expect(metaRes.isError).toBe(false);
      expect(metaRes.structured?.updated).toBe(2);
      expect(Array.isArray(capturedOsaItems[0])).toBe(true);

      const badMeta = await callTool("set_media", { items_json: "{}" }, ctx);
      expect(badMeta.isError).toBe(true);
      const badOrg = await callTool("organize_media", { spec_json: "{}" }, ctx);
      expect(badOrg.isError).toBe(true);

      const delRes = await callTool(
        "delete_media",
        { ids: ["A111-MANAGED/L0/001"] },
        ctx,
      );
      expect(delRes.isError).toBe(false);
      expect(delRes.structured?.deleted).toEqual(["A111-MANAGED/L0/001"]);
      expect(capturedHelperSpecs[1]?.ids).toEqual(["A111-MANAGED/L0/001"]);
    } finally {
      ctx.store.close();
    }
  });

  test("organize_media and set_media reject non-default MACOS_PHOTOS_ROOT with live runners", async () => {
    const root = createFixtureLibrary();
    const ctx = await createContext(root);
    try {
      const orgRes = await callTool(
        "organize_media",
        {
          spec_json: JSON.stringify({
            root_folder: "Shoots",
            trip_folder: "2026-12 Taipei",
          }),
        },
        ctx,
      );
      expect(orgRes.isError).toBe(true);
      expect(orgRes.text).toContain("active system Photos library");

      const metaRes = await callTool("set_media", { items_json: "[]" }, ctx);
      expect(metaRes.isError).toBe(true);
      expect(metaRes.text).toContain("active Photos.app library");

      const delRes = await callTool(
        "delete_media",
        { ids: ["A111-MANAGED/L0/001"] },
        ctx,
      );
      expect(delRes.isError).toBe(true);
      expect(delRes.text).toContain("active system Photos library");
    } finally {
      ctx.store.close();
    }
  });

  test("delete_media rejects malformed photos-helper responses", async () => {
    const root = createFixtureLibrary();
    const ctx = await createContext(root, undefined, async () => ({
      ok: true,
      deleted: [123],
    }));
    try {
      const res = await callTool(
        "delete_media",
        { ids: ["A111-MANAGED/L0/001"] },
        ctx,
      );
      expect(res.isError).toBe(true);
      expect(res.text).toContain("Malformed photos-helper delete response");
    } finally {
      ctx.store.close();
    }
  });
});

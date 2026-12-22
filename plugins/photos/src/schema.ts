import type { Database } from "bun:sqlite";

export type Relation = { t: string; c: string };

export type PhotosRelations = {
  entities: Map<string, number>;
  albums: Relation;
  members: Relation;
  keywords: Relation;
  attrs: Relation;
};

export function resolvePhotosRelations(db: Database): PhotosRelations {
  const entities = new Map(
    db
      .query<{ Z_ENT: number; Z_NAME: string }, []>(
        "select Z_ENT,Z_NAME from Z_PRIMARYKEY",
      )
      .all()
      .map((r) => [r.Z_NAME, r.Z_ENT]),
  );
  const tables = db
    .query<{ name: string }, []>(
      "select name from sqlite_master where type='table'",
    )
    .all()
    .map((r) => r.name);

  function relation(
    suffix: string,
    col: string,
    owner: string,
    member: string,
  ): Relation {
    const preferred = "Z_" + entities.get(owner) + suffix;
    const t = tables.includes(preferred)
      ? preferred
      : tables.find((name) =>
          new RegExp("^Z_[0-9]+" + suffix + "$").test(name),
        );
    if (!t) throw Error("Missing relation " + suffix);
    const cols = db
      .query<{ name: string }, []>("pragma table_info(" + t + ")")
      .all();
    const c =
      cols.find(
        (column) => column.name === "Z_" + entities.get(member) + col,
      ) ??
      cols.find((column) =>
        new RegExp("^Z_[0-9]+" + col + "$").test(column.name),
      );
    if (!c) throw Error("Missing relation column " + col);
    return { t, c: c.name };
  }

  return {
    entities,
    albums: relation("ASSETS", "ALBUMS", "Album", "Album"),
    members: relation("ASSETS", "ASSETS", "Album", "Asset"),
    keywords: relation(
      "KEYWORDS",
      "KEYWORDS",
      "AdditionalAssetAttributes",
      "Keyword",
    ),
    attrs: relation(
      "KEYWORDS",
      "ASSETATTRIBUTES",
      "AdditionalAssetAttributes",
      "AdditionalAssetAttributes",
    ),
  };
}

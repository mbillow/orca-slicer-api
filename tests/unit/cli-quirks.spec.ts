import { createWriteStream, promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import archiver from "archiver";
import { Open } from "unzipper";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  filamentColours,
  legacyBambuVersion,
  rewriteZipEntry,
  stampLegacyBambuProject,
  stampLegacyBambuVersion,
} from "../../src/routes/slicing/cli-quirks";
import { buildSliceArgs } from "../../src/routes/slicing/slicing.service";
import type { ProfileJson } from "../../src/routes/slicing/profile-resolver";

const PLA = "Bambu PLA Basic @BBL P3C";

describe("filamentColours", () => {
  it("returns one color per slot", () => {
    const profiles: ProfileJson[] = [
      { name: PLA, filament_colour: ["#BB3D43"] },
      { name: PLA, filament_colour: ["#000000"] },
      { name: PLA, filament_colour: "#FFFFFFFF" },
    ];
    expect(filamentColours(profiles)).toEqual(["#BB3D43", "#000000", "#FFFFFFFF"]);
  });

  it("keeps identical colors (the CLI then rightly drops the tower)", () => {
    const profiles: ProfileJson[] = [
      { filament_colour: ["#FFFFFF"] },
      { filament_colour: ["#FFFFFF"] },
    ];
    expect(filamentColours(profiles)).toEqual(["#FFFFFF", "#FFFFFF"]);
  });

  it("returns null for a single filament", () => {
    expect(filamentColours([{ filament_colour: ["#FFFFFF"] }])).toBeNull();
  });

  it("returns null when any slot has no usable color", () => {
    expect(filamentColours([{ filament_colour: ["#FFFFFF"] }, {}])).toBeNull();
    expect(
      filamentColours([{ filament_colour: ["#FFFFFF"] }, { filament_colour: ["red"] }]),
    ).toBeNull();
  });
});

describe("buildSliceArgs with filament colors", () => {
  const base = {
    settings: {},
    printerPath: "/w/printer.json",
    presetPath: "/w/preset.json",
    filamentPaths: ["/w/f1.json", "/w/f2.json"],
    outputDir: "/w/out",
    inPath: "/w/model.3mf",
  };

  it("passes them after --load-filaments", () => {
    const args = buildSliceArgs({ ...base, filamentColours: ["#BB3D43", "#000000"] });
    const i = args.indexOf("--filament-colour");
    expect(args[i + 1]).toBe("#BB3D43;#000000");
    expect(i).toBe(args.indexOf("--load-filaments") + 2);
  });

  it("leaves the command unchanged without them", () => {
    expect(buildSliceArgs({ ...base, filamentColours: [] })).toEqual(buildSliceArgs(base));
    expect(buildSliceArgs(base)).not.toContain("--filament-colour");
  });
});

describe("stampLegacyBambuVersion", () => {
  const model = (app: string) =>
    `<?xml version="1.0"?>\n<model>\n <metadata name="Application">${app}</metadata>\n <metadata name="Title">x</metadata>\n</model>`;

  it("raises a 1.x BambuStudio stamp to exactly 2.0.0", () => {
    expect(stampLegacyBambuVersion(model("BambuStudio-01.10.01.50"))).toBe(
      model("BambuStudio-02.00.00.00"),
    );
  });

  it("leaves a project older than 1.5.9 alone (translate_old must still run)", () => {
    expect(stampLegacyBambuVersion(model("BambuStudio-01.05.08.20"))).toBeNull();
    expect(stampLegacyBambuVersion(model("BambuStudio-01.04.00.00"))).toBeNull();
    expect(legacyBambuVersion(model("BambuStudio-01.05.08.20"))).toBe("BambuStudio-01.05.08.20");
  });

  it("stamps from 1.5.9 up", () => {
    expect(stampLegacyBambuVersion(model("BambuStudio-01.05.09.00"))).toBe(
      model("BambuStudio-02.00.00.00"),
    );
  });

  it("leaves a 2.x project alone", () => {
    expect(stampLegacyBambuVersion(model("BambuStudio-02.00.00.00"))).toBeNull();
    expect(stampLegacyBambuVersion(model("BambuStudio-02.09.02.62"))).toBeNull();
  });

  it("accepts a single-quoted attribute", () => {
    const xml = `<model><metadata name='Application'>BambuStudio-01.09.07.52</metadata></model>`;
    expect(stampLegacyBambuVersion(xml)).toBe(
      `<model><metadata name='Application'>BambuStudio-02.00.00.00</metadata></model>`,
    );
  });

  it("reports the legacy stamp", () => {
    expect(legacyBambuVersion(model("BambuStudio-01.10.01.50"))).toBe("BambuStudio-01.10.01.50");
    expect(legacyBambuVersion(model("BambuStudio-02.00.00.00"))).toBeNull();
  });

  it("leaves other slicers' projects alone", () => {
    expect(stampLegacyBambuVersion(model("OrcaSlicer-01.09.00"))).toBeNull();
    expect(stampLegacyBambuVersion("<model/>")).toBeNull();
  });
});

describe("zip rewriting", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "cli-quirks-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function makeZip(file: string, entries: Array<[string, string]>) {
    await new Promise<void>((resolve, reject) => {
      const out = createWriteStream(file);
      const zip = archiver("zip");
      out.on("close", () => resolve());
      zip.on("error", reject);
      zip.pipe(out);
      for (const [name, body] of entries) zip.append(body, { name });
      void zip.finalize();
    });
  }

  async function readZip(file: string) {
    const d = await Open.file(file);
    return Promise.all(
      d.files.map(async (f) => [f.path, (await f.buffer()).toString()] as [string, string]),
    );
  }

  const project = (app: string): Array<[string, string]> => [
    ["[Content_Types].xml", "<Types/>"],
    ["3D/3dmodel.model", `<model><metadata name="Application">${app}</metadata></model>`],
    ["Metadata/project_settings.config", JSON.stringify({ filament_settings_id: [PLA, PLA] })],
    ["Metadata/plate_1.gcode", "G1 X0\n".repeat(1000)],
  ];

  it("stamps an old project and keeps every other entry and the order", async () => {
    const file = path.join(dir, "p.3mf");
    await makeZip(file, project("BambuStudio-01.10.01.50"));
    expect(await stampLegacyBambuProject(file, { stamp: true })).toEqual({
      legacyVersion: "BambuStudio-01.10.01.50",
      stamped: true,
    });
    const after = await readZip(file);
    const expected = project("BambuStudio-02.00.00.00");
    expect(after).toEqual(expected);
  });

  it("writes sizes in the local headers, without data descriptors", async () => {
    const file = path.join(dir, "p.3mf");
    await makeZip(file, project("BambuStudio-01.10.01.50"));
    await stampLegacyBambuProject(file, { stamp: true });
    const d = await Open.file(file);
    const raw = await fs.readFile(file);
    for (const f of d.files) {
      const flags = raw.readUInt16LE(f.offsetToLocalFileHeader + 6);
      expect(flags & 0x0008).toBe(0);
      expect(raw.readUInt32LE(f.offsetToLocalFileHeader + 18)).toBe(f.compressedSize);
    }
  });

  it("does not touch a 2.x project", async () => {
    const file = path.join(dir, "p.3mf");
    await makeZip(file, project("BambuStudio-02.09.02.62"));
    const before = await fs.readFile(file);
    expect(await stampLegacyBambuProject(file, { stamp: true })).toEqual({
      legacyVersion: null,
      stamped: false,
    });
    expect(await fs.readFile(file)).toEqual(before);
  });

  it("only reports a legacy project when not asked to stamp it", async () => {
    const file = path.join(dir, "p.3mf");
    await makeZip(file, project("BambuStudio-01.10.01.50"));
    const before = await fs.readFile(file);
    expect(await stampLegacyBambuProject(file, { stamp: false })).toEqual({
      legacyVersion: "BambuStudio-01.10.01.50",
      stamped: false,
    });
    expect(await fs.readFile(file)).toEqual(before);
  });

  it("copies untouched entries' compressed bytes as they were", async () => {
    const file = path.join(dir, "p.3mf");
    await makeZip(file, project("BambuStudio-01.10.01.50"));
    const rawEntry = async (name: string) => {
      const d = await Open.file(file);
      const f = d.files.find((e) => e.path === name)!;
      const raw = await fs.readFile(file);
      const start =
        f.offsetToLocalFileHeader + 30 +
        raw.readUInt16LE(f.offsetToLocalFileHeader + 26) +
        raw.readUInt16LE(f.offsetToLocalFileHeader + 28);
      return raw.subarray(start, start + f.compressedSize);
    };
    const gcodeBefore = await rawEntry("Metadata/plate_1.gcode");
    await stampLegacyBambuProject(file, { stamp: true });
    expect(await rawEntry("Metadata/plate_1.gcode")).toEqual(gcodeBefore);
  });

  it("replaces one entry and keeps the rest", async () => {
    const file = path.join(dir, "r.3mf");
    await makeZip(file, project("BambuStudio-02.09.02.62"));
    const changed = await rewriteZipEntry(file, "Metadata/project_settings.config", () =>
      Buffer.from("{}"),
    );
    expect(changed).toBe(true);
    const entries = Object.fromEntries(await readZip(file));
    expect(entries["Metadata/project_settings.config"]).toBe("{}");
    expect(entries["Metadata/plate_1.gcode"]).toBe("G1 X0\n".repeat(1000));
  });

  it("returns false for a missing entry", async () => {
    const file = path.join(dir, "p.3mf");
    await makeZip(file, [["a.txt", "a"]]);
    expect(await rewriteZipEntry(file, "nope", () => Buffer.from("x"))).toBe(false);
  });
});

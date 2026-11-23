import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  nameFilamentVariants,
  type ProfileJson,
} from "../../src/routes/slicing/profile-resolver";
import { sliceModel } from "../../src/routes/slicing/slicing.service";

// bambuddy#3136: a flattened Bambu filament profile carries one value per
// extruder variant of its printer but names only "Direct Drive Standard", so
// the CLI sliced a High Flow nozzle with the Standard values (21 instead of
// 40 mm3/s). Bambu Studio 02.09.01.70 names them from the printer.

const STANDARD = "Direct Drive Standard";
const HIGH_FLOW = "Direct Drive High Flow";
const E3D = "Direct Drive E3D High Flow";

function p2s08(): ProfileJson {
  return {
    name: "Bambu Lab P2S 0.8 nozzle",
    nozzle_diameter: ["0.8"],
    extruder_variant_list: [`${STANDARD},${HIGH_FLOW}`],
    printer_extruder_variant: [STANDARD, HIGH_FLOW],
  };
}

// `named` null: a profile that names no variants at all (undefined would take
// the default).
function pla(values: string[], named: string[] | null = [STANDARD]): ProfileJson {
  const profile: ProfileJson = {
    name: "Bambu PLA Basic @BBL P2S 0.8 nozzle",
    filament_max_volumetric_speed: values,
    nozzle_temperature: values.map(() => "220"),
  };
  if (named) profile.filament_extruder_variant = named;
  return profile;
}

describe("nameFilamentVariants", () => {
  it("names the variants of a P2S 0.8 profile as the GUI does", () => {
    const out = nameFilamentVariants(pla(["21", "40"]), p2s08());
    expect(out.filament_extruder_variant).toEqual([STANDARD, HIGH_FLOW]);
    expect(out.filament_self_index).toEqual(["1", "1"]);
    // The values themselves are left as they are.
    expect(out.filament_max_volumetric_speed).toEqual(["21", "40"]);
  });

  it("names three variants on a P2S 0.4", () => {
    const printer = { ...p2s08(), extruder_variant_list: [`${STANDARD},${HIGH_FLOW},${E3D}`] };
    const out = nameFilamentVariants(pla(["21", "40", "21"]), printer);
    expect(out.filament_extruder_variant).toEqual([STANDARD, HIGH_FLOW, E3D]);
    expect(out.filament_self_index).toEqual(["1", "1", "1"]);
  });

  it("treats a profile that names nothing as naming Standard", () => {
    const out = nameFilamentVariants(pla(["21", "40"], null), p2s08());
    expect(out.filament_extruder_variant).toEqual([STANDARD, HIGH_FLOW]);
  });

  it("reads the count from any per-variant setting", () => {
    const filament = pla(["21"]);
    filament.nozzle_temperature = ["220", "225"];
    expect(nameFilamentVariants(filament, p2s08()).filament_extruder_variant).toEqual([
      STANDARD,
      HIGH_FLOW,
    ]);
  });

  it("leaves a profile that already names its variants alone", () => {
    // Its own index layout too: rewriting it to all "1" would move values
    // between extruders.
    const filament = pla(["21", "40"], [STANDARD, HIGH_FLOW]);
    filament.filament_self_index = ["1", "2"];
    const before = structuredClone(filament);
    expect(nameFilamentVariants(filament, p2s08())).toEqual(before);
  });

  it("leaves an unnamed profile alone when the printer does not list Standard first", () => {
    // The CLI reads an unnamed profile as Standard; naming its values after a
    // list that starts elsewhere would give them the wrong variants.
    const printer = { ...p2s08(), extruder_variant_list: [`${HIGH_FLOW},${STANDARD}`] };
    const filament = pla(["40", "21"], null);
    const before = structuredClone(filament);
    expect(nameFilamentVariants(filament, printer)).toEqual(before);
  });

  it("leaves a profile with one value alone", () => {
    const filament = pla(["21"]);
    const before = structuredClone(filament);
    expect(nameFilamentVariants(filament, p2s08())).toEqual(before);
  });

  it("leaves a profile whose value count is not the printer's alone", () => {
    const filament = pla(["21", "40", "21"]);
    const before = structuredClone(filament);
    expect(nameFilamentVariants(filament, p2s08())).toEqual(before);
  });

  it("leaves a profile whose named variant is not where the printer has it", () => {
    const filament = pla(["21", "40"], [HIGH_FLOW]);
    const before = structuredClone(filament);
    expect(nameFilamentVariants(filament, p2s08())).toEqual(before);
  });

  it("names a dual-nozzle printer's variants once, as the GUI does on an H2D 0.8", () => {
    const h2d08 = {
      ...p2s08(),
      nozzle_diameter: ["0.8", "0.8"],
      extruder_variant_list: [`${STANDARD},${HIGH_FLOW}`, `${STANDARD},${HIGH_FLOW}`],
    };
    const out = nameFilamentVariants(pla(["30", "40"]), h2d08);
    expect(out.filament_extruder_variant).toEqual([STANDARD, HIGH_FLOW]);
    expect(out.filament_self_index).toEqual(["1", "1"]);
  });

  it("leaves an H2D 0.4, whose extruders differ, alone", () => {
    // Four distinct variants over both extruders, three values: not measured.
    const h2d04 = {
      ...p2s08(),
      nozzle_diameter: ["0.4", "0.4"],
      extruder_variant_list: [
        `${STANDARD},${HIGH_FLOW},${E3D}`,
        `${STANDARD},${HIGH_FLOW},Direct Drive TPU High Flow,${E3D}`,
      ],
    };
    const filament = pla(["25", "40", "25"]);
    const before = structuredClone(filament);
    expect(nameFilamentVariants(filament, h2d04)).toEqual(before);
  });

  it("leaves the profile alone without a printer", () => {
    const filament = pla(["21", "40"]);
    const before = structuredClone(filament);
    expect(nameFilamentVariants(filament, undefined)).toEqual(before);
    expect(nameFilamentVariants(filament, { name: "No variants" })).toEqual(before);
  });
});

describe("sliceModel names the filament's variants from the printer", () => {
  let dir: string;
  let savedPath: string | undefined;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "variants-"));
    // A stand-in slicer: hands the filament profile it was given back as the
    // sliced output, so the test sees exactly what the CLI would load.
    const fake = path.join(dir, "fake-slicer.sh");
    await fs.writeFile(
      fake,
      [
        "#!/bin/sh",
        'while [ "$#" -gt 0 ]; do',
        '  case "$1" in',
        '    --load-filaments) filament="$2"; shift ;;',
        '    --outputdir) out="$2"; shift ;;',
        "  esac",
        "  shift",
        "done",
        'cp "$filament" "$out/plate_1.gcode"',
      ].join("\n"),
      { mode: 0o755 },
    );
    savedPath = process.env.ORCASLICER_PATH;
    process.env.ORCASLICER_PATH = fake;
  });

  afterEach(async () => {
    if (savedPath === undefined) delete process.env.ORCASLICER_PATH;
    else process.env.ORCASLICER_PATH = savedPath;
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("loads the P2S 0.8 PLA profile with both variants named", async () => {
    const result = await sliceModel(Buffer.from("solid cube\nendsolid cube\n"), "cube.stl", {}, {
      printer: Buffer.from(JSON.stringify({ ...p2s08(), type: "machine" })),
      preset: Buffer.from(JSON.stringify({ name: "0.40mm Standard @BBL P2S 0.8 nozzle", type: "process" })),
      filaments: [Buffer.from(JSON.stringify({ ...pla(["21", "40"]), type: "filament" }))],
    });
    try {
      const loaded = JSON.parse(await fs.readFile(result.gcodes[0], "utf-8")) as ProfileJson;
      expect(loaded.filament_extruder_variant).toEqual([STANDARD, HIGH_FLOW]);
      expect(loaded.filament_self_index).toEqual(["1", "1"]);
    } finally {
      await fs.rm(result.workdir, { recursive: true, force: true });
    }
  });
});

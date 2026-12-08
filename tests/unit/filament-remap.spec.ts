import { describe, expect, it } from "vitest";
import {
  buildSliceArgs,
  parseFilamentRemap,
  parseNoSlice,
} from "../../src/routes/slicing/slicing.service";
import { AppError } from "../../src/middleware/error";

// Bambu Studio color mixing (bambuddy#3919): three physical slots and two mixes,
// with a filament added as slot 4, so the mixes move from 4-5 to 5-6.
const remap = {
  oldToNew: [1, 2, 3, 5, 6],
  colours: ["#0090DA", "#E24585", "#FCE300", "#FF8000", "#6F517D", "#D26251"],
  isMixed: [false, false, false, false, true, true],
  components: ["", "", "", "", "1,2", "2,3"],
  ratios: ["", "", "", "", "0.4000,0.6000", "0.5000,0.5000"],
  gradient: [false, false, false, false, false, true],
  gradientRange: ["", "", "", "", "", "0.9000,0.1000"],
  gradientCurve: ["", "", "", "", "", ""],
};

const base = {
  printerPath: "/w/input/printer.json",
  presetPath: "/w/input/preset.json",
  filamentPaths: [
    "/w/input/filament_1.json",
    "/w/input/filament_2.json",
    "/w/input/filament_3.json",
    "/w/input/filament_4.json",
  ],
  outputDir: "/w/output",
  inPath: "/w/input/model.3mf",
};

describe("parseFilamentRemap", () => {
  it("returns undefined without a remap", () => {
    expect(parseFilamentRemap({}, 4)).toBeUndefined();
    expect(parseFilamentRemap({ filamentRemap: "" }, 4)).toBeUndefined();
  });

  it("parses a remap", () => {
    expect(
      parseFilamentRemap({ filamentRemap: JSON.stringify(remap) }, 4),
    ).toEqual(remap);
  });

  it.each([
    ["not JSON", "{"],
    [
      "a per-slot list of the wrong length",
      JSON.stringify({ ...remap, ratios: ["", ""] }),
    ],
    [
      "a new id out of range",
      JSON.stringify({ ...remap, oldToNew: [1, 2, 3, 5, 7] }),
    ],
    ["a missing list", JSON.stringify({ ...remap, isMixed: undefined })],
    [
      "a colour that is not hex",
      JSON.stringify({ ...remap, colours: [...remap.colours.slice(1), "red"] }),
    ],
  ])("rejects %s", (_, raw) => {
    expect(() => parseFilamentRemap({ filamentRemap: raw }, 4)).toThrow(
      AppError,
    );
  });

  it("rejects more uploaded profiles than slots", () => {
    expect(() =>
      parseFilamentRemap({ filamentRemap: JSON.stringify(remap) }, 7),
    ).toThrow(AppError);
  });
});

describe("parseNoSlice", () => {
  it("is off unless asked for", () => {
    expect(parseNoSlice({ exportType: "3mf" })).toBe(false);
    expect(parseNoSlice({ exportType: "3mf", noSlice: "false" })).toBe(false);
  });

  it("takes true or 1", () => {
    expect(parseNoSlice({ exportType: "3mf", noSlice: "true" })).toBe(true);
    expect(parseNoSlice({ exportType: "3mf", noSlice: "1" })).toBe(true);
    expect(parseNoSlice({ exportType: "3mf", noSlice: true })).toBe(true);
  });

  it("needs a 3MF export", () => {
    expect(() => parseNoSlice({ noSlice: "true" })).toThrow(AppError);
  });
});

describe("buildSliceArgs with a filament remap", () => {
  const args = buildSliceArgs({
    ...base,
    settings: { exportType: "3mf" },
    filamentColours: ["#111111", "#222222", "#333333", "#444444"],
    remap,
    noSlice: true,
  });

  const value = (flag: string) => args[args.indexOf(flag) + 1];

  it("leaves out --slice when asked not to slice", () => {
    expect(args).not.toContain("--slice");
    expect(args.slice(0, 2)).toEqual(["--export-3mf", "result.3mf"]);
  });

  it("pads the filament list with empty entries for the mixes", () => {
    expect(value("--load-filaments")).toBe(
      "/w/input/filament_1.json;/w/input/filament_2.json;/w/input/filament_3.json;/w/input/filament_4.json;;",
    );
    expect(args).toContain("--load-defaultfila");
  });

  it("passes one colour per new slot, once", () => {
    expect(args.filter((a) => a === "--filament-colour")).toHaveLength(1);
    expect(value("--filament-colour")).toBe(remap.colours.join(";"));
  });

  it("passes the mix lists and the map in the spellings the CLI reads", () => {
    expect(value("--filament-mixed-components")).toBe(";;;;1,2;2,3");
    expect(value("--filament-mixed-sublayer-ratios")).toBe(
      ";;;;0.4000,0.6000;0.5000,0.5000",
    );
    expect(value("--filament-mixed-gradient-range")).toBe(";;;;;0.9000,0.1000");
    expect(value("--old-to-new-filament-map")).toBe("1,2,3,5,6");
    // Bool lists only parse as one --flag=value argument.
    expect(args).toContain("--filament-is-mixed=0,0,0,0,1,1");
    expect(args).toContain("--filament-mixed-gradient=0,0,0,0,0,1");
  });

  it("leaves out an all-empty curve list", () => {
    expect(args).not.toContain("--filament-mixed-gradient-curve");
  });

  it("passes a curve list that has a curve", () => {
    const withCurve = buildSliceArgs({
      ...base,
      settings: { exportType: "3mf" },
      remap: { ...remap, gradientCurve: ["", "", "", "", "", "0,0;1,1"] },
    });
    expect(
      withCurve[withCurve.indexOf("--filament-mixed-gradient-curve") + 1],
    ).toBe(";;;;;0,0;1,1");
  });
});

describe("buildSliceArgs without a remap", () => {
  it("is what it was", () => {
    const args = buildSliceArgs({ ...base, settings: { exportType: "3mf" } });
    expect(args).toContain("--slice");
    expect(args).not.toContain("--load-defaultfila");
    expect(args[args.indexOf("--load-filaments") + 1]).toBe(
      base.filamentPaths.join(";"),
    );
  });
});

/**
 * Work around two BambuStudio CLI behaviours that make a server slice differ
 * from the same project sliced in the GUI (bambuddy#3825). Both are in
 * src/BambuStudio.cpp (checked at v02.09.02.62) and only bite when a BBL 3MF
 * is sliced with `--load-settings`/`--load-filaments`, which is every
 * Bambuddy profile slice.
 *
 * 1. Same-name filament presets lose the prime tower. When every loaded
 *    preset has the same name (four AMS slots of the same PLA), the CLI
 *    treats the job as single-filament and forces `enable_prime_tower` off.
 *    Its own way out is `--filament-colour`: with more than one distinct
 *    color it keeps the tower. The flag also recomputes the flush volumes
 *    from those colors, which is what the GUI does whenever presets or
 *    colors change (auto_calculate_flush defaults to "all").
 *
 * 2. Pre-2.0 projects lose tree supports. A project saved by BambuStudio
 *    < 2.0.0 runs the CLI's "keep old params" conversion after the loaded
 *    presets are applied, turning `tree(auto)` into `normal(auto)` (and the
 *    tower to its legacy shape). The GUI never does this to presets the user
 *    picked, so the project is stamped as 2.0.0 to skip that conversion; see
 *    stampLegacyBambuVersion for why exactly 2.0.0. Not needed without
 *    --load-settings: the CLI then keeps the file's own settings.
 *
 * Fix (1) only after (2): the tower restored on a still-legacy project gets
 * the legacy shape, which can run off the bed and fail the slice.
 */
import { promises as fs } from "fs";
import * as zlib from "zlib";
import { promisify } from "util";
import { Open } from "unzipper";
import type { ProfileJson } from "./profile-resolver";

const MODEL_ENTRY = "3D/3dmodel.model";
const LEGACY_STAMP = "02.00.00.00";
// open tag, "BambuStudio-", major, the rest of the version, close tag
const APPLICATION_RE =
  /(<metadata\s+name=["']Application["']\s*>\s*)(BambuStudio-)(\d+)\.(\d+\.\d+(?:\.\d+)?)(\s*<\/metadata>)/;

/**
 * The per-slot colors to pass as `--filament-colour`, read from each loaded
 * filament profile's `filament_colour` (Bambuddy writes the slot's color
 * there). Null when there are fewer than two filaments or any slot has no
 * color, so the flag is only ever passed complete.
 */
export function filamentColours(profiles: ProfileJson[]): string[] | null {
  if (profiles.length < 2) return null;
  const colors: string[] = [];
  for (const p of profiles) {
    const raw = p.filament_colour;
    const color = Array.isArray(raw) ? raw[0] : raw;
    if (typeof color !== "string" || !/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(color)) {
      return null;
    }
    colors.push(color);
  }
  return colors;
}

/**
 * The `Application` stamp of a pre-2.0 BambuStudio project, e.g.
 * "BambuStudio-01.10.01.50", or null for 2.0+ and other slicers' projects.
 */
export function legacyBambuVersion(modelXml: string): string | null {
  const m = APPLICATION_RE.exec(modelXml);
  if (!m || Number(m[3]) >= 2) return null;
  return `${m[2]}${m[3]}.${m[4]}`;
}

/**
 * The model XML with a pre-2.0 BambuStudio `Application` stamp raised to
 * 2.0.0, or null when it must stay as it is: not a BambuStudio project,
 * already 2.0+, or older than 1.5.9.
 *
 * The CLI gates its old-project conversions on the file version
 * (BambuStudio.cpp, `Semver old_version...`):
 *   < 1.5.9  translate_old (moves objects from the old bed origin) and
 *            regenerate_thumbnails
 *   < 2.0.0  keep_old_params (the one that resets tree(auto) supports)
 *   < 2.2.0  enable_wrapping_detection reset
 *   < 2.7.0  skirt_per_object reset
 * 2.0.0 is the lowest version past the keep_old_params gate, so it skips that
 * conversion alone and the 2.2 / 2.7 ones still run. A project older than
 * 1.5.9 isn't stamped at all: raising it would also skip translate_old and
 * misplace its objects.
 */
export function stampLegacyBambuVersion(modelXml: string): string | null {
  if (legacyBambuVersion(modelXml) === null) return null;
  const m = APPLICATION_RE.exec(modelXml);
  if (!m) return null;
  const [minor, patch] = m[4].split(".").map(Number);
  const major = Number(m[3]);
  const atLeast159 =
    major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 9)));
  if (!atLeast159) return null;
  return modelXml.replace(
    APPLICATION_RE,
    (_all, open: string, app: string, _major, _rest, close: string) =>
      `${open}${app}${LEGACY_STAMP}${close}`,
  );
}

export interface LegacyProjectResult {
  /** The pre-2.0 stamp found, or null when the project is 2.0+ / not BambuStudio. */
  legacyVersion: string | null;
  /** Whether the stamp was raised to 2.0.0 on disk. */
  stamped: boolean;
}

/**
 * Check a 3MF for a pre-2.0 BambuStudio stamp and, when `stamp` is set, raise
 * it to 2.0.0 in place. `stamped` stays false when the zip can't be rewritten
 * (e.g. it would need ZIP64), so the caller can tell a legacy project that is
 * still legacy from one that was fixed.
 */
export async function stampLegacyBambuProject(
  threeMfPath: string,
  { stamp }: { stamp: boolean },
): Promise<LegacyProjectResult> {
  let legacyVersion: string | null = null;
  const stamped = await rewriteZipEntry(threeMfPath, MODEL_ENTRY, (data) => {
    const xml = data.toString("utf-8");
    legacyVersion = legacyBambuVersion(xml);
    if (legacyVersion === null || !stamp) return null;
    const out = stampLegacyBambuVersion(xml);
    return out === null ? null : Buffer.from(out, "utf-8");
  });
  return { legacyVersion, stamped };
}

const ZIP32_LIMIT = 0xfffffffe;
const COPY_CHUNK = 1 << 20;
const deflateRaw = promisify(zlib.deflateRaw);

/**
 * Replace one entry of a zip file, keeping every other entry, the entry
 * order, names and timestamps.
 *
 * `transform` gets the entry's bytes and returns the new bytes, or null to
 * leave the file untouched (then nothing is rewritten). Untouched entries are
 * copied as their original compressed bytes, so a large plate G-code is never
 * inflated or re-deflated, and only the replaced entry is compressed (off the
 * event loop). Entries are written the way Python's zipfile and BambuStudio's
 * own writer do it: sizes and CRC in the local header, no data descriptors.
 * Gives up (returns false, file untouched) on encrypted entries or anything
 * that would need ZIP64.
 */
export async function rewriteZipEntry(
  zipPath: string,
  entryName: string,
  transform: (data: Buffer) => Buffer | null,
): Promise<boolean> {
  const dir = await Open.file(zipPath);
  const target = dir.files.find((f) => f.path === entryName);
  if (!target) return false;
  const replacement = transform(await target.buffer());
  if (replacement === null) return false;
  if (dir.files.length > 0xffff) return false;
  for (const f of dir.files) {
    if (
      f.flags & 0x0001 ||
      f.compressedSize > ZIP32_LIMIT ||
      f.uncompressedSize > ZIP32_LIMIT ||
      f.offsetToLocalFileHeader > ZIP32_LIMIT
    ) {
      return false;
    }
  }
  const targetStored = target.compressionMethod === 0;
  const targetPayload = targetStored ? replacement : await deflateRaw(replacement);
  if (targetPayload.length > ZIP32_LIMIT) return false;

  const tmpPath = `${zipPath}.rewrite`;
  const src = await fs.open(zipPath, "r");
  let out: fs.FileHandle | undefined;
  try {
    out = await fs.open(tmpPath, "w");
    const central: Buffer[] = [];
    let offset = 0;
    for (const file of dir.files) {
      const isTarget = file === target;
      const header = Buffer.alloc(30);
      await src.read(header, 0, 30, file.offsetToLocalFileHeader);
      if (header.readUInt32LE(0) !== 0x04034b50) {
        throw new Error(`no local header for ${file.path}`);
      }
      const dataStart =
        file.offsetToLocalFileHeader + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);

      const name = file.pathBuffer;
      const flags = file.flags & ~0x0008;
      const method = isTarget ? (targetStored ? 0 : 8) : file.compressionMethod;
      const crc = isTarget ? zlib.crc32(replacement) >>> 0 : file.crc32 >>> 0;
      const compressed = isTarget ? targetPayload.length : file.compressedSize;
      const size = isTarget ? replacement.length : file.uncompressedSize;
      if (offset > ZIP32_LIMIT) {
        await out.close();
        out = undefined;
        await fs.rm(tmpPath, { force: true });
        return false;
      }

      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(Math.max(20, file.versionsNeededToExtract), 4);
      local.writeUInt16LE(flags, 6);
      local.writeUInt16LE(method, 8);
      local.writeUInt16LE(file.lastModifiedTime, 10);
      local.writeUInt16LE(file.lastModifiedDate, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(compressed, 18);
      local.writeUInt32LE(size, 22);
      local.writeUInt16LE(name.length, 26);
      local.writeUInt16LE(0, 28);
      await out.write(local);
      await out.write(name);
      if (isTarget) {
        await out.write(targetPayload);
      } else {
        const chunk = Buffer.alloc(Math.min(COPY_CHUNK, Math.max(compressed, 1)));
        let copied = 0;
        while (copied < compressed) {
          const want = Math.min(chunk.length, compressed - copied);
          const { bytesRead } = await src.read(chunk, 0, want, dataStart + copied);
          if (bytesRead === 0) throw new Error(`${file.path} is truncated`);
          await out.write(chunk, 0, bytesRead);
          copied += bytesRead;
        }
      }

      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(file.versionMadeBy, 4);
      cd.writeUInt16LE(Math.max(20, file.versionsNeededToExtract), 6);
      cd.writeUInt16LE(flags, 8);
      cd.writeUInt16LE(method, 10);
      cd.writeUInt16LE(file.lastModifiedTime, 12);
      cd.writeUInt16LE(file.lastModifiedDate, 14);
      cd.writeUInt32LE(crc, 16);
      cd.writeUInt32LE(compressed, 20);
      cd.writeUInt32LE(size, 24);
      cd.writeUInt16LE(name.length, 28);
      cd.writeUInt32LE(file.externalFileAttributes >>> 0, 38);
      cd.writeUInt32LE(offset, 42);
      central.push(cd, name);

      offset += local.length + name.length + compressed;
    }

    const cdBuf = Buffer.concat(central);
    if (offset > ZIP32_LIMIT || cdBuf.length > ZIP32_LIMIT) {
      await out.close();
      out = undefined;
      await fs.rm(tmpPath, { force: true });
      return false;
    }
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(dir.files.length, 8);
    eocd.writeUInt16LE(dir.files.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    await out.write(cdBuf);
    await out.write(eocd);
    await out.close();
    out = undefined;
    await fs.rename(tmpPath, zipPath);
    return true;
  } catch (err) {
    await out?.close().catch(() => undefined);
    await fs.rm(tmpPath, { force: true });
    throw err;
  } finally {
    await src.close();
  }
}

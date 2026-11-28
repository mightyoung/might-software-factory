import { MAX_GLB_BYTES, openStaticGlb, type StaticGlb } from "./glbIntake.ts";

import { inspectPreviewUnits, type SourceUnit } from "./modelUnits.ts";

export type LocalAssetMetadata = {
  id: string;
  name: string;
  size: number;
  sourceUnit: SourceUnit;
  dimensionsMetres: number[];
  checkUnits: boolean;
  metrics: StaticGlb["metrics"];
};
export const MAX_LOCAL_ASSET_ENTRIES = 8;
export const MAX_LOCAL_ASSET_BANK_BYTES = 32 * 1024 * 1024;

export const validLocalAssetName = (name: string) => name === name.trim() &&
  name.toLowerCase().endsWith(".glb") && name.length <= 128 && !/[/:\\]|\p{Cc}/u.test(name);

export async function localAssetDigest(bytes: ArrayBuffer): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
}


export class LocalAssetBank {
  private entries = new Map<string, { asset: LocalAssetMetadata; bytes: ArrayBuffer }>();
  private used = 0;
  private readonly maxEntries: number;
  constructor(maxEntries = MAX_LOCAL_ASSET_ENTRIES) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > MAX_LOCAL_ASSET_ENTRIES) throw new RangeError("模型库容量不合法。");
    this.maxEntries = maxEntries;
  }

  async register(rawName: string, data: ArrayBuffer, sourceUnit: SourceUnit = "m"): Promise<LocalAssetMetadata> {
    if (sourceUnit !== "m" && sourceUnit !== "mm") throw new Error("GLB：模型源单位不合法。");
    const name = rawName.trim();
    if (!validLocalAssetName(name) || data.byteLength > MAX_GLB_BYTES)
      throw new Error("GLB：需要大小和名称符合要求的本地模型。");
    const bytes = data.slice(0);
    const id = await localAssetDigest(bytes);
    const prior = this.entries.get(id);
    if (prior) return structuredClone(prior.asset);
    if (this.entries.size >= this.maxEntries || this.used + bytes.byteLength > MAX_LOCAL_ASSET_BANK_BYTES)
      throw new Error("当前会话模型库容量已满，请先移除一个模型。");
    const model = openStaticGlb(bytes);
    try {
      const { meters: dimensionsMetres, checkUnits } = inspectPreviewUnits(model.metrics.dimensions, sourceUnit);
      const asset = { id, name, size: bytes.byteLength, sourceUnit, dimensionsMetres, checkUnits, metrics: model.metrics };
      this.entries.set(id, { asset, bytes });
      this.used += bytes.byteLength;
      return structuredClone(asset);
    } finally {
      model.dispose();
    }
  }

  list() { return [...this.entries.values()].map(({ asset }) => structuredClone(asset)); }
  /** Detached metadata only: no bytes, paths, credentials, or web URLs. */
  manifest() { return { format: "might-local-asset-metadata-v1" as const, assets: this.list() }; }
  read(id: string) { return this.entries.get(id)?.bytes.slice(0) ?? null; }
  remove(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return false;
    this.entries.delete(id);
    this.used -= entry.bytes.byteLength;
    return true;
  }
}

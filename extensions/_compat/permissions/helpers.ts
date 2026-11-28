/**
 * fork 类型守卫/取值辅助（搬运）。
 *
 * 来源：fork（@dyyz1993/pi-coding-agent 0.78，tag fork-final-0.78.14）
 *   src/utils/type-helpers.ts
 *
 * 搬运范围：permissions 运行时实际引用的子集（asRecord / isObject /
 * getStringField / getPathArg / UnknownRecord）。fork 原文件还有 asArray /
 * assertString，permissions 没用到，未搬。逻辑逐行对应；格式按本仓
 * prettier 重排。
 */

/** Type alias for unknown object records (simplifies signatures). */
export type UnknownRecord = Record<string, unknown>;

/**
 * Cast unknown to Record after runtime validation.
 * Returns empty object if input is not a valid plain object.
 */
export function asRecord(input: unknown): UnknownRecord {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    return input as UnknownRecord;
  }
  return {};
}

/** Type guard for plain objects (non-null, object, not array). */
export function isObject(input: unknown): input is UnknownRecord {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}

/**
 * Get string field from record by trying multiple key variants.
 * Commonly used for file_path/filePath/path alternatives.
 */
export function getStringField(record: UnknownRecord, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

/**
 * Get path argument from tool input by trying common key variants.
 * Convenience wrapper for getStringField.
 */
export function getPathArg(input: unknown): string | undefined {
  if (!isObject(input)) return undefined;
  return getStringField(input, ["file_path", "filePath", "path"]);
}

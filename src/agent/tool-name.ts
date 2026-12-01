// CPA disguises each tool as `mcp__<server>__<word>_<name>` and restores only the full form. The model
// sometimes returns the name without the `mcp__<server>__` prefix, which CPA forwards unchanged, and
// scripts pass the disguised names straight to callTool.
const disguisedToolName = /^(?:mcp__[a-z0-9_]+?__)?[a-z0-9]+_([a-z0-9_]+)$/;

/** The available tool `name` refers to, read through CPA's disguise; an unrecognized name is returned unchanged. */
export function canonicalToolName(name: string, available: ReadonlySet<string>): string {
  if (available.has(name)) return name;
  const original = disguisedToolName.exec(name)?.[1];
  return original !== undefined && available.has(original) ? original : name;
}

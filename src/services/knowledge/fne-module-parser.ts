import type { ModuleDeclaration, UserModuleApi, UserModuleAssembly, UserModuleParam } from "./module-library";

export interface FneModuleInspection {
  fne_path: string;
  file_sha256: string;
  metadata: { guid?: string; name?: string; version?: unknown; description?: string; dependencies?: unknown };
  counts: { commands?: number; dataTypes?: number };
  commands: Array<Record<string, unknown>>;
  data_types: Array<Record<string, unknown>>;
  coverage: Record<string, unknown>;
  warnings: string[];
}

const text = (value: unknown) => typeof value === "string" ? value : value == null ? "" : String(value);

function params(items: unknown): UserModuleParam[] {
  return Array.isArray(items) ? items.map((raw, index) => {
    const item = raw as Record<string, unknown>;
    return {
      name: text(item.name) || `参数${index + 1}`,
      type: text(item.typeName) || text(item.dataType),
      array: item.receiveVariableArray === true || item.receiveArrayData === true,
      byRef: item.receiveVariable === true || item.receiveVariableOrArray === true,
      optional: item.optional === true || item.defaultIsEmpty === true,
      description: text(item.description) || text(item.remark),
    };
  }) : [];
}

export function mapFneInspection(inspection: FneModuleInspection): {
  apis: UserModuleApi[];
  assemblies: UserModuleAssembly[];
  declarations: ModuleDeclaration[];
} {
  const apis: UserModuleApi[] = [];
  const declarations: ModuleDeclaration[] = [];
  const assemblies = new Map<string, UserModuleAssembly>();
  const moduleName = text(inspection.metadata.name) || "FNE支持库";
  const addAssembly = (name: string, description: string, line: number, publicMethodCount = 0) => {
    if (!name) return;
    const current = assemblies.get(name);
    if (current) current.publicMethodCount += publicMethodCount;
    else assemblies.set(name, { name, line, description, publicMethodCount });
  };
  addAssembly(moduleName, text(inspection.metadata.description) || "FNE 支持库", 1);

  for (const [index, raw] of (inspection.commands ?? []).entries()) {
    const name = text(raw.name);
    if (!name) continue;
    const owner = text(raw.className) || text(raw.category) || moduleName;
    const commandParams = params(raw.parameters);
    const returnType = text(raw.returnType) || text(raw.returnDataType);
    const signature = `${returnType || "无返回值"} ${name}（${commandParams.map(item => `${item.name}: ${item.type}`).join("，")}）`.trim();
    const isPublic = raw.isPublic !== false;
    const line = Number(raw.index ?? index) + 1;
    apis.push({ id: `fne-command-${index}`, kind: "subprogram", name, className: owner, returnType, signature, description: text(raw.description) || text(raw.remark), line, params: commandParams, isPublic });
    addAssembly(owner, "FNE 支持库", line, isPublic ? 1 : 0);
  }

  for (const [index, raw] of (inspection.data_types ?? []).entries()) {
    const name = text(raw.name);
    if (!name) continue;
    const line = Number(raw.index ?? index) + 1;
    declarations.push({ kind: "数据类型", name, signature: `数据类型 ${name}`, line });
    const events = Array.isArray(raw.events) ? raw.events : [];
    for (const [eventIndex, eventValue] of events.entries()) {
      const event = eventValue as Record<string, unknown>;
      const eventName = text(event.name);
      if (!eventName) continue;
      const eventParams = params(event.parameters);
      const eventLine = line + eventIndex;
      const returnType = text(event.returnType) || text(event.returnDataType);
      apis.push({ id: `fne-type-${index}-${eventIndex}`, kind: "datatype", name: eventName, className: name, returnType, signature: `${returnType || "无返回值"} ${eventName}（${eventParams.map(item => `${item.name}: ${item.type}`).join("，")}）`.trim(), description: text(event.description) || text(event.remark), line: eventLine, params: eventParams, isPublic: true });
    }
  }

  return { apis, assemblies: Array.from(assemblies.values()).sort((a, b) => a.line - b.line), declarations };
}

export function formatFneInspection(inspection: FneModuleInspection): string {
  return [
    `.FNE支持库 ${inspection.metadata.name ?? "未命名"}`,
    `GUID: ${inspection.metadata.guid ?? "未知"}`,
    `命令数: ${inspection.counts.commands ?? inspection.commands.length}`,
    `数据类型数: ${inspection.counts.dataTypes ?? inspection.data_types.length}`,
    ...inspection.commands.map(command => `命令：${String(command.name ?? "")}`),
  ].join("\n");
}

export function fneCoverageWarning(inspection: FneModuleInspection): string | null {
  const warnings = inspection.warnings.filter(Boolean);
  if (inspection.coverage.truncated === true || inspection.coverage.extraction_complete === false) {
    warnings.unshift("FNE 元数据导出不完整，索引仅包含探测器已导出的条目。");
  }
  return warnings.length ? Array.from(new Set(warnings)).join("；") : null;
}

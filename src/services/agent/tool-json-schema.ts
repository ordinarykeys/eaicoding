/** Convert legacy nullable schemas without changing data stored in defaults or enums. */
export function toolJsonSchema(value: unknown, forModel = false): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> = { ...source };
  delete result.nullable;
  for (const key of Object.keys(result)) {
    const child = result[key];
    if (!child || typeof child !== 'object') continue;
    if (['properties', 'patternProperties', 'definitions', '$defs'].includes(key)) {
      if (Array.isArray(child)) continue;
      const schemas: Record<string, unknown> = { ...child };
      for (const name of Object.keys(schemas)) schemas[name] = toolJsonSchema(schemas[name], forModel);
      result[key] = schemas;
    } else if (['items', 'additionalItems', 'additionalProperties', 'not', 'if', 'then', 'else', 'contains'].includes(key)
      || (Array.isArray(child) && ['anyOf', 'oneOf', 'allOf'].includes(key))) {
      result[key] = Array.isArray(child) ? child.map(schema => toolJsonSchema(schema, forModel)) : toolJsonSchema(child, forModel);
    }
  }
  // Model APIs accept homogeneous arrays; execution still validates each tuple position.
  if (forModel && Array.isArray(result.items)) {
    const tuple = result.items;
    const choices = [...new Map(tuple.map(schema => [JSON.stringify(schema), schema])).values()];
    const extra = result.additionalItems;
    if (extra && typeof extra === 'object') choices.push(extra);
    result.items = (extra === false || (extra && typeof extra === 'object')) && choices.length
      ? choices.length === 1 ? choices[0] : { anyOf: choices } : {};
    if (extra === false) result.maxItems = Math.min(typeof result.maxItems === 'number' ? result.maxItems : tuple.length, tuple.length);
    delete result.additionalItems;
  }
  if (source.nullable === true) {
    const { description, default: defaultValue, ...schema } = result;
    return {
      ...(description === undefined ? {} : { description }),
      ...(defaultValue === undefined ? {} : { default: defaultValue }),
      anyOf: [schema, { type: 'null' }],
    };
  }
  return result;
}

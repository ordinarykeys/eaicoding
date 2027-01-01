import { Validator, type Schema } from 'jsonschema';
import type { ToolDefinition } from '@/types/llm';
import { toolJsonSchema } from './tool-json-schema';

const validator = new Validator();
const schemas = new WeakMap<ToolDefinition, Schema>();

export function validateToolArguments(definition: ToolDefinition, args: unknown) {
  let schema = schemas.get(definition);
  if (!schema) {
    try {
      schema = toolJsonSchema(definition.parameters) as Schema;
      schemas.set(definition, schema);
    } catch (error) {
      throw new Error(`工具 ${definition.name} 的参数 Schema 无法校验：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  let result;
  try {
    result = validator.validate(args, schema, {
      nestedErrors: true,
      required: true,
      skipAttributes: ['format'],
    });
  } catch (error) {
    throw new Error(`工具 ${definition.name} 的参数 Schema 无法校验：${error instanceof Error ? error.message : String(error)}`);
  }

  if (!result.valid) throw new Error('工具参数不符合 Schema：' + result.toString());
}

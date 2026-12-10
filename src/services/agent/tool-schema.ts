import Ajv from 'ajv';
import type { ToolDefinition } from '@/types/llm';
import { toolJsonSchema } from './tool-json-schema';
const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
const validators = new WeakMap<ToolDefinition, ReturnType<Ajv['compile']>>();
export function validateToolArguments(definition: ToolDefinition, args: unknown) {
  let validate = validators.get(definition);
  if (!validate) { validate = ajv.compile(toolJsonSchema(definition.parameters) as object); validators.set(definition, validate); }
  if (!validate(args)) throw new Error('工具参数不符合 Schema：' + ajv.errorsText(validate.errors));
}

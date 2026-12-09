import type { Backend } from './families'
import { jsonObject } from './text'

const SCHEMA_PREFIX = 'Worker output schema:'
const REVIEW_PREFIX = 'Worker review:'
export const JSON_ENVELOPE = JSON.stringify({
  type: 'object', properties: { json: { type: 'string' } }, required: ['json'], additionalProperties: false,
})

export type Schema = Record<string, unknown>
export type Review = 'standard' | 'adversarial'
export const VERDICTS = ['pass', 'fail']
export const SEVERITIES = ['critical', 'high', 'medium', 'low']
export const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: VERDICTS },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: SEVERITIES },
          file: { type: 'string' },
          line: { type: 'integer', minimum: 0 },
          title: { type: 'string' },
          body: { type: 'string' },
        },
        required: ['severity', 'file', 'line', 'title', 'body'],
        additionalProperties: false,
      },
    },
  },
  required: ['verdict', 'findings'],
  additionalProperties: false,
}

export const schemaObject = (value: unknown): value is Schema => !!value && typeof value === 'object' && !Array.isArray(value)
const SCHEMA_KEYS = new Set([
  'type', 'title', 'description', 'properties', 'required', 'additionalProperties',
  'items', 'enum', 'const', '$defs', 'definitions', '$ref', 'anyOf',
  'pattern', 'format', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
  'multipleOf', 'minItems', 'maxItems',
])
const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])

function schemaReference(root: Schema, ref: unknown): Schema | undefined {
  if (ref === '#') return root
  if (typeof ref !== 'string') return undefined
  const match = /^#\/(\$defs|definitions)\/([^/]+)$/.exec(ref)
  if (!match) return undefined
  const definitions = root[match[1]!]
  const key = match[2]!.replace(/~1/g, '/').replace(/~0/g, '~')
  const target = schemaObject(definitions) && Object.hasOwn(definitions, key) ? definitions[key] : undefined
  return schemaObject(target) ? target : undefined
}

// Strict Codex objects require every property. A null from an optional slot
// stands for omission when handing the result back to Claude Code.
function strictCodexSchema(root: Schema): Schema {
  function convert(node: unknown, path: string, inUnion = false): Schema {
    const reject = (reason: string): never => { throw new Error(`Codex output schema at ${path}: ${reason}.`) }
    if (!schemaObject(node)) return reject('expected a schema object')
    const out = { ...node }
    for (const key of Object.keys(node))
      if (!SCHEMA_KEYS.has(key)) reject(`unsupported keyword "${key}"`)
    const types = Array.isArray(node.type) ? node.type : [node.type]
    if (Object.hasOwn(node, 'type') && (types.some(t => !SCHEMA_TYPES.has(t)) ||
        (Array.isArray(node.type) && (types.length !== 2 || new Set(types).size !== 2 || !types.includes('null')))))
      reject('use a single type or a nullable type pair')
    if ('$ref' in node && (inUnion || !schemaReference(root, node.$ref) ||
        Object.keys(node).some(k => !['$ref', 'title', 'description'].includes(k))))
      reject('use a standalone reference to the root or one of its definitions, outside anyOf')
    if ('anyOf' in node) {
      if (!Array.isArray(node.anyOf) || !node.anyOf.length) return reject('anyOf must be a nonempty array')
      if ('type' in node || 'properties' in node || 'items' in node) reject('anyOf cannot be combined with type, properties, or items')
      out.anyOf = node.anyOf.map((child, i) => convert(child, `${path}.anyOf[${i}]`, true))
    }
    if (types.includes('object')) {
      if ('additionalProperties' in node && node.additionalProperties !== false) reject('additionalProperties must be false')
      const properties = node.properties ?? {}
      if (!schemaObject(properties)) return reject('properties must be an object')
      const required = node.required ?? []
      if (!Array.isArray(required) || required.some(key => typeof key !== 'string' || !Object.hasOwn(properties, key)))
        return reject('required must list declared property names')
      out.properties = Object.fromEntries(Object.entries(properties).map(([key, child]) => {
        const childSchema = convert(child, `${path}.properties[${JSON.stringify(key)}]`, inUnion)
        if (required.includes(key)) return [key, childSchema]
        if (inUnion) reject('optional properties inside anyOf are unsupported')
        return [key, { anyOf: [childSchema, { type: 'null' }] }]
      }))
      out.additionalProperties = false
      out.required = Object.keys(properties)
    } else if (['properties', 'required', 'additionalProperties'].some(k => k in node)) {
      reject('object keywords require an object type')
    }
    if (types.includes('array')) out.items = convert(node.items, `${path}.items`, inUnion)
    else if ('items' in node) reject('items requires an array type')
    for (const key of ['$defs', 'definitions']) {
      if (!(key in node)) continue
      const definitions = node[key]
      if (!schemaObject(definitions) || node !== root) return reject(`${key} must be an object at the root`)
      out[key] = Object.fromEntries(Object.entries(definitions).map(([name, child]) =>
        [name, convert(child, `${path}.${key}[${JSON.stringify(name)}]`)]))
    }
    if ('const' in node) {
      if ('enum' in node) reject('const cannot be combined with enum')
      delete out.const
      out.enum = [node.const]
    }
    if (!('type' in node || 'anyOf' in node || '$ref' in node || 'enum' in out))
      reject('expected a type, anyOf, enum, const or reference')
    return out
  }
  return convert(root, '$')
}

export function omitOptionalNulls(root: Schema, result: Schema): Schema {
  function visit(value: unknown, node: Schema, followed = new Set<Schema>()): unknown {
    if (node.$ref) {
      const target = schemaReference(root, node.$ref)
      if (target && !followed.has(target)) {
        followed.add(target)
        return visit(value, target, followed)
      }
    }
    if (Array.isArray(value) && schemaObject(node.items)) {
      const items = node.items
      return value.map(item => visit(item, items))
    }
    if (!schemaObject(value) || !schemaObject(node.properties)) return value
    const properties = node.properties
    const required = Array.isArray(node.required) ? node.required : []
    return Object.fromEntries(Object.entries(value).flatMap(([key, child]) => {
      const childSchema = Object.hasOwn(properties, key) ? properties[key] : undefined
      if (!schemaObject(childSchema)) return [[key, child]]
      if (child === null && !required.includes(key)) return []
      return [[key, visit(child, childSchema)]]
    }))
  }
  return visit(result, root) as Schema
}

export function hasWorkerHeader(prompt: string) {
  const header = prompt.trimStart()
  return header.startsWith(SCHEMA_PREFIX) || header.startsWith(REVIEW_PREFIX)
}

export function workerPrompt(backend: Backend, prompt: string): { prompt: string; review?: Review; outputSchema?: string; originalSchema?: Schema } {
  if (!hasWorkerHeader(prompt)) return { prompt }
  prompt = prompt.trimStart()
  let review: Review | undefined
  if (prompt.startsWith(REVIEW_PREFIX)) {
    const newline = prompt.indexOf('\n')
    const mode = prompt.slice(REVIEW_PREFIX.length, newline < 0 ? undefined : newline).trim()
    if (mode !== 'standard' && mode !== 'adversarial') throw new Error('Worker review must be standard or adversarial.')
    review = mode
    prompt = newline < 0 ? '' : prompt.slice(newline + 1).trimStart()
  }
  let schema: Schema | undefined = review ? REVIEW_SCHEMA : undefined
  if (prompt.startsWith(SCHEMA_PREFIX)) {
    const newline = prompt.indexOf('\n')
    schema = newline < 0 ? undefined : jsonObject(prompt.slice(SCHEMA_PREFIX.length, newline))
    prompt = newline < 0 ? '' : prompt.slice(newline + 1).trimStart()
    if (!schema || !prompt) throw new Error('Worker output schema must be a single-line JSON object followed by the agent prompt.')
  }
  if (review) {
    prompt = prompt.trimStart()
    if (!prompt) throw new Error('Worker review must be followed by the agent prompt.')
  }
  return schema ? { prompt, review, ...workerSchema(backend, schema) } : { prompt }
}

export function workerSchema(backend: Backend, schema: Schema) {
  if (schema.type !== 'object') throw new Error(`${backend === 'agy' ? 'Antigravity' : 'Codex'} requires an output schema with root type "object".`)
  return {
    outputSchema: JSON.stringify(backend === 'codex' ? strictCodexSchema(schema) : schema),
    originalSchema: backend === 'codex' ? schema : undefined,
  }
}

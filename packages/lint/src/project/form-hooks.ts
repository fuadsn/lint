// TanStack Form's `createFormHook` puts registered components on the
// object `useAppForm()` returns and on the `<form.AppField>` render
// argument (`Object.assign(field, fieldComponents)`). Those tags are
// member expressions, so import resolution never sees them. A member is
// judged as the component the call registers, and the wrapper pass
// follows it from there. Anything this cannot prove is left unresolved.

import * as fs from "node:fs"

import { walk } from "./ast"
import { mtimeOf, NODE_MODULES } from "./fs"
import { definingExportOf } from "./modules"
import { parseSource } from "./parser"

export type FormComponentRef = {
  file: string
  name: string
  // The import specifier as written, or "" for a component in `file`.
  source: string
}

// `formKnown` is false when `formComponents` may contain keys that were
// not read. `AppField` is then not assumed to be the built-in render
// prop, because a registered component of that name replaces it.
export type FormHook = {
  form: Map<string, FormComponentRef | null>
  field: Map<string, FormComponentRef | null>
  formKnown: boolean
}

export type FormMember = {
  ref: FormComponentRef
  // The tag as written, `form.SubmitButton`.
  wrapper: string
}

export type FormMemberIndex = {
  find(element: any): FormMember | null
}

type HookSlot = { kind: "hook"; hook: FormHook }
type FactorySlot = { kind: "factory"; hook: FormHook }
type ValueSlot = { kind: "form" | "field"; hook: FormHook }
type Slot = HookSlot | FactorySlot | ValueSlot | { kind: "blocked" }

type Scope = Map<string, Slot>

const BLOCKED: Slot = { kind: "blocked" }
const EMPTY_BINDINGS = new Map<string, HookSlot | FactorySlot>()
const EMPTY_INDEX: FormMemberIndex = { find: () => null }
const TANSTACK_FORM = /^@tanstack\/react-form(?:\/|$)/
const TANSTACK_FORM_FILE = /[\\/]node_modules[\\/]@tanstack[\\/]react-form[\\/]/

const bindingsCache = new Map<
  string,
  { mtime: number; bindings: Map<string, HookSlot | FactorySlot> }
>()
const visiting = new Set<string>()

function unwrap(node: any) {
  while (
    node &&
    (node.type === "TSAsExpression" ||
      node.type === "TSNonNullExpression" ||
      node.type === "TSSatisfiesExpression" ||
      node.type === "TSTypeAssertion" ||
      node.type === "ParenthesizedExpression" ||
      node.type === "ChainExpression")
  ) {
    node = node.expression
  }
  return node
}

function keyName(prop: any) {
  if (!prop || prop.computed) return null
  if (prop.key?.type === "Identifier") return prop.key.name as string
  if (prop.key?.type === "Literal" && prop.key.value != null) {
    return String(prop.key.value)
  }
  return null
}

function isFunction(node: any) {
  return (
    node?.type === "FunctionDeclaration" ||
    node?.type === "FunctionExpression" ||
    node?.type === "ArrowFunctionExpression"
  )
}

function bindingNames(pattern: any, out: string[] = []) {
  if (!pattern) return out
  if (pattern.type === "Identifier") out.push(pattern.name)
  else if (pattern.type === "AssignmentPattern") bindingNames(pattern.left, out)
  else if (pattern.type === "RestElement") bindingNames(pattern.argument, out)
  else if (pattern.type === "ObjectPattern") {
    for (const prop of pattern.properties ?? []) {
      if (prop.type === "RestElement") bindingNames(prop.argument, out)
      else if (prop.type === "Property") bindingNames(prop.value, out)
    }
  } else if (pattern.type === "ArrayPattern") {
    for (const element of pattern.elements ?? []) bindingNames(element, out)
  }
  return out
}

function rangeKey(node: any) {
  if (Array.isArray(node?.range)) return `${node.range[0]}:${node.range[1]}`
  if (typeof node?.start === "number" && typeof node?.end === "number") {
    return `${node.start}:${node.end}`
  }
  return null
}

function declarationOf(statement: any) {
  if (
    statement?.type === "ExportNamedDeclaration" ||
    statement?.type === "ExportDefaultDeclaration"
  ) {
    return statement.declaration
  }
  return statement
}

function importsOf(ast: any) {
  const imports = new Map<
    string,
    { source: string; original: string; namespace: boolean }
  >()
  for (const statement of ast?.body ?? []) {
    if (statement?.type !== "ImportDeclaration") continue
    if (statement.importKind === "type") continue
    const source = statement.source?.value
    if (typeof source !== "string") continue
    for (const spec of statement.specifiers ?? []) {
      if (spec.importKind === "type") continue
      const local = spec.local?.name
      if (!local) continue
      const original =
        spec.type === "ImportSpecifier"
          ? (spec.imported?.name ?? spec.imported?.value ?? local)
          : spec.type === "ImportDefaultSpecifier"
            ? "default"
            : local
      imports.set(local, {
        source,
        original,
        namespace: spec.type === "ImportNamespaceSpecifier",
      })
    }
  }
  return imports
}

// A direct property write (`form.SubmitButton = X`, `delete form.X`,
// `form[name] = X`) can replace a registered component. A write through
// another property (`form.state.value = 1`) does not. One tainted name
// covers every binding of that name: a shadowed write drops a member
// rather than risking the wrong component.
function collectTaint(ast: any) {
  const taint = new Map<string, Set<string> | "all">()
  const mark = (name: string, prop: string | null) => {
    if (!name) return
    const current = taint.get(name)
    if (current === "all") return
    if (prop === null) {
      taint.set(name, "all")
      return
    }
    const props = current ?? new Set<string>()
    props.add(prop)
    taint.set(name, props)
  }
  walk(ast, (node) => {
    let target: any = null
    if (node.type === "AssignmentExpression") target = node.left
    else if (node.type === "UpdateExpression") target = node.argument
    else if (node.type === "UnaryExpression" && node.operator === "delete") {
      target = node.argument
    } else if (
      (node.type === "ForInStatement" || node.type === "ForOfStatement") &&
      node.left?.type === "Identifier"
    ) {
      mark(node.left.name, null)
      return
    }
    if (isObjectAssign(node)) {
      mark(unwrap(node.arguments[0]).name, null)
      return
    }
    if (target?.type === "Identifier") {
      mark(target.name, null)
      return
    }
    if (target?.type !== "MemberExpression") return
    if (target.object?.type !== "Identifier") return
    if (target.computed || target.property?.type !== "Identifier") {
      mark(target.object.name, null)
      return
    }
    mark(target.object.name, target.property.name)
  })
  return taint
}

function isObjectAssign(node: any) {
  if (node?.type !== "CallExpression") return false
  const callee = unwrap(node.callee)
  const target = unwrap(node.arguments?.[0])
  if (target?.type !== "Identifier") return false
  return (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    callee.object?.type === "Identifier" &&
    callee.object.name === "Object" &&
    callee.property?.name === "assign"
  )
}

type LocalBinding = { fn: true } | { alias: any }

// Module-level components and object literals. A binding that is
// assigned, passed to a call, or handed to `Object.assign` is dropped:
// the value createFormHook receives may no longer be what was written.
function moduleBindings(
  ast: any,
  imports: Map<
    string,
    { source: string; original: string; namespace: boolean }
  >,
  file: string
) {
  const objects = new Map<string, any>()
  const locals = new Map<string, LocalBinding>()
  for (const statement of ast?.body ?? []) {
    const decl = declarationOf(statement)
    if (decl?.type === "FunctionDeclaration" && decl.id?.name) {
      locals.set(decl.id.name, { fn: true })
    }
    if (decl?.type !== "VariableDeclaration" || decl.kind !== "const") continue
    for (const declarator of decl.declarations ?? []) {
      if (declarator.id?.type !== "Identifier" || !declarator.init) continue
      const init = unwrap(declarator.init)
      if (init?.type === "ObjectExpression")
        objects.set(declarator.id.name, init)
      else if (isFunction(init)) locals.set(declarator.id.name, { fn: true })
      else if (init?.type === "Identifier" || isMemoCall(init)) {
        locals.set(declarator.id.name, { alias: init })
      }
    }
  }
  const unsafe = new Set<string>()
  const drop = (name: string | undefined) => {
    if (name && (objects.has(name) || locals.has(name))) unsafe.add(name)
  }
  walk(ast, (node) => {
    if (node.type === "AssignmentExpression") {
      if (node.left?.type === "Identifier") drop(node.left.name)
      let object = node.left
      while (object?.type === "MemberExpression") object = object.object
      if (object?.type === "Identifier") drop(object.name)
    } else if (node.type === "UpdateExpression") {
      drop(node.argument?.name)
    } else if (isObjectAssign(node)) {
      const target = unwrap(node.arguments[0])?.name
      if (target && objects.has(target)) unsafe.add(target)
    } else if (
      node.type === "CallExpression" &&
      !isCreateFormHookCallee(node, imports, file)
    ) {
      // A call can mutate an object it receives. A component passed to
      // `memo` is still that component, so only object literals are dropped.
      for (const arg of node.arguments ?? []) {
        const name = unwrap(arg)?.name
        if (name && objects.has(name)) unsafe.add(name)
      }
    }
  })
  for (const name of unsafe) {
    objects.delete(name)
    locals.delete(name)
  }
  return { objects, locals }
}

function isMemoCall(expr: any) {
  if (expr?.type !== "CallExpression" || expr.optional) return false
  if (!expr.arguments?.length) return false
  const callee = unwrap(expr.callee)
  let name = ""
  if (callee?.type === "Identifier") name = callee.name
  else if (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    callee.object?.type === "Identifier" &&
    callee.object.name === "React" &&
    callee.property?.type === "Identifier"
  ) {
    name = callee.property.name
  }
  return name === "memo" || name === "forwardRef"
}

function isTanstackFormSource(source: string) {
  return TANSTACK_FORM.test(source)
}

function isCreateFormHookCallee(
  call: any,
  imports: Map<
    string,
    { source: string; original: string; namespace: boolean }
  >,
  file: string
) {
  const callee = unwrap(call?.callee)
  if (callee?.type === "Identifier")
    return isCreateFormHookName(callee.name, imports, file)
  if (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    callee.property?.name === "createFormHook" &&
    callee.object?.type === "Identifier"
  ) {
    const imported = imports.get(callee.object.name)
    return !!imported?.namespace && isTanstackFormSource(imported.source)
  }
  return false
}

const createFormHookNames = new WeakMap<object, Map<string, boolean>>()

function isCreateFormHookName(
  name: string,
  imports: Map<
    string,
    { source: string; original: string; namespace: boolean }
  >,
  file: string
) {
  let known = createFormHookNames.get(imports)
  if (!known) {
    known = new Map()
    createFormHookNames.set(imports, known)
  }
  const cached = known.get(name)
  if (cached !== undefined) return cached
  const imported = imports.get(name)
  let found = false
  if (imported && !imported.namespace) {
    if (
      imported.original === "createFormHook" &&
      isTanstackFormSource(imported.source)
    ) {
      found = true
    } else {
      const binding = definingExportOf(imported.source, imported.original, file)
      found =
        !!binding &&
        binding.name === "createFormHook" &&
        TANSTACK_FORM_FILE.test(binding.file)
    }
  }
  known.set(name, found)
  return found
}

function asObject(
  expr: any,
  objects: Map<string, any>,
  seen: Set<any>,
  depth: number
): any {
  expr = unwrap(expr)
  if (!expr || depth > 4) return null
  if (expr.type === "ObjectExpression") {
    if (seen.has(expr)) return null
    return expr
  }
  if (expr.type !== "Identifier" || seen.has(expr.name)) return null
  const found = objects.get(expr.name)
  if (!found) return null
  seen.add(expr.name)
  return found
}

function propertyOf(
  expr: any,
  key: string,
  objects: Map<string, any>,
  seen: Set<any>,
  depth: number
): { value: any; found: boolean; certain: boolean } {
  const object = asObject(expr, objects, seen, depth)
  if (!object) return { value: null, found: false, certain: false }
  let value = null
  let found = false
  let certain = true
  for (const prop of object.properties ?? []) {
    if (prop.type === "SpreadElement" || prop.type === "RestElement") {
      const inner = propertyOf(prop.argument, key, objects, seen, depth + 1)
      if (!inner.certain) {
        certain = false
        found = false
        value = null
      } else if (inner.found) {
        value = inner.value
        found = true
        certain = true
      }
      continue
    }
    if (prop.type !== "Property") {
      certain = false
      found = false
      value = null
      continue
    }
    const name = keyName(prop)
    if (name === null) {
      certain = false
      found = false
      value = null
      continue
    }
    if (name === key) {
      value = prop.value
      found = true
      certain = true
    }
  }
  return { value, found, certain }
}

function componentRefOf(
  expr: any,
  file: string,
  imports: Map<
    string,
    { source: string; original: string; namespace: boolean }
  >,
  locals: Map<string, LocalBinding>,
  depth = 0,
  seen: Set<string> = new Set()
): FormComponentRef | null {
  expr = unwrap(expr)
  for (let hop = 0; hop < 3 && isMemoCall(expr); hop++) {
    expr = unwrap(expr.arguments[0])
  }
  if (!expr || depth > 6) return null
  if (expr.type === "Identifier") {
    if (seen.has(expr.name)) return null
    const imported = imports.get(expr.name)
    if (imported?.namespace) return null
    if (imported) {
      const binding = definingExportOf(imported.source, imported.original, file)
      if (!binding || binding.name === "*" || NODE_MODULES.test(binding.file)) {
        return null
      }
      return { file: binding.file, name: binding.name, source: imported.source }
    }
    const local = locals.get(expr.name)
    if (!local) return null
    seen.add(expr.name)
    if ("fn" in local) return { file, name: expr.name, source: "" }
    return componentRefOf(local.alias, file, imports, locals, depth + 1, seen)
  }
  if (
    expr.type !== "MemberExpression" ||
    expr.computed ||
    expr.object?.type !== "Identifier" ||
    expr.property?.type !== "Identifier"
  ) {
    return null
  }
  const imported = imports.get(expr.object.name)
  if (!imported) return null
  const exportName = imported.namespace
    ? expr.property.name
    : `${imported.original}.${expr.property.name}`
  const binding = definingExportOf(imported.source, exportName, file)
  if (!binding || binding.name === "*" || NODE_MODULES.test(binding.file)) {
    return null
  }
  return { file: binding.file, name: binding.name, source: imported.source }
}

function readMap(
  expr: any,
  file: string,
  imports: Map<
    string,
    { source: string; original: string; namespace: boolean }
  >,
  locals: Map<string, LocalBinding>,
  objects: Map<string, any>,
  seen: Set<any>,
  depth: number
) {
  const object = asObject(expr, objects, seen, depth)
  const entries = new Map<string, FormComponentRef | null>()
  if (!object) return { entries, complete: false }
  if (seen.has(object)) return { entries, complete: false }
  seen.add(object)
  const tainted = new Set<string>()
  let complete = true
  const taint = () => {
    complete = false
    for (const key of entries.keys()) tainted.add(key)
  }
  for (const prop of object.properties ?? []) {
    if (prop.type === "SpreadElement" || prop.type === "RestElement") {
      const inner = readMap(
        prop.argument,
        file,
        imports,
        locals,
        objects,
        seen,
        depth + 1
      )
      if (!inner.complete) taint()
      else {
        for (const [key, ref] of inner.entries) {
          entries.set(key, ref)
          tainted.delete(key)
        }
      }
      continue
    }
    if (prop.type !== "Property") {
      taint()
      continue
    }
    const key = keyName(prop)
    if (key === null) {
      taint()
      continue
    }
    entries.set(key, componentRefOf(prop.value, file, imports, locals))
    tainted.delete(key)
  }
  for (const key of tainted) entries.delete(key)
  seen.delete(object)
  return { entries, complete }
}

function readHook(
  call: any,
  file: string,
  imports: Map<
    string,
    { source: string; original: string; namespace: boolean }
  >,
  locals: Map<string, LocalBinding>,
  objects: Map<string, any>
): FormHook | null {
  if (!isCreateFormHookCallee(call, imports, file)) return null
  if (call.arguments?.length !== 1) return null
  const seen = new Set<any>()
  const formProp = propertyOf(
    call.arguments[0],
    "formComponents",
    objects,
    seen,
    0
  )
  const fieldSeen = new Set<any>()
  const fieldProp = propertyOf(
    call.arguments[0],
    "fieldComponents",
    objects,
    fieldSeen,
    0
  )
  let form = new Map<string, FormComponentRef | null>()
  let formKnown = formProp.certain
  if (formProp.certain && formProp.found) {
    const read = readMap(
      formProp.value,
      file,
      imports,
      locals,
      objects,
      new Set(),
      0
    )
    form = read.entries
    if (!read.complete) formKnown = false
  }
  let field = new Map<string, FormComponentRef | null>()
  if (fieldProp.certain && fieldProp.found) {
    field = readMap(
      fieldProp.value,
      file,
      imports,
      locals,
      objects,
      new Set(),
      0
    ).entries
  }
  return { form, field, formKnown }
}

function lookup(scopes: Scope[], name: string) {
  for (let i = scopes.length - 1; i >= 0; i--) {
    const slot = scopes[i].get(name)
    if (slot) return slot
  }
  return null
}

// Bindings a file exports as `useAppForm` or as the createFormHook
// result itself. Importers resolve a name through `definingExportOf`
// and look it up here. A cycle resolves to nothing.
export function formBindingsIn(file: string) {
  if (!file || NODE_MODULES.test(file) || visiting.has(file))
    return EMPTY_BINDINGS
  const mtime = mtimeOf(file)
  if (mtime === null) return EMPTY_BINDINGS
  const cached = bindingsCache.get(file)
  if (cached && cached.mtime === mtime) return cached.bindings
  let source = ""
  try {
    source = fs.readFileSync(file, "utf8")
  } catch {
    return EMPTY_BINDINGS
  }
  if (!source.includes("createFormHook")) {
    const empty = EMPTY_BINDINGS
    bindingsCache.set(file, { mtime, bindings: empty })
    return empty
  }
  let ast: any
  try {
    ast = parseSource(source, file)
  } catch {
    return EMPTY_BINDINGS
  }
  visiting.add(file)
  try {
    const bindings = analyze(ast, file).bindings
    bindingsCache.set(file, { mtime, bindings })
    return bindings
  } finally {
    visiting.delete(file)
  }
}

function hasJsxMember(node: any): boolean {
  if (!node || typeof node !== "object") return false
  if (node.type === "JSXMemberExpression") return true
  for (const key of Object.keys(node)) {
    if (key === "parent") continue
    const value = node[key]
    if (Array.isArray(value)) {
      for (const child of value) if (hasJsxMember(child)) return true
    } else if (hasJsxMember(value)) return true
  }
  return false
}

export function indexFormMembers(ast: any, file: string): FormMemberIndex {
  if (!ast?.body || !file || !hasJsxMember(ast)) return EMPTY_INDEX
  return analyze(ast, file).index
}

function analyze(ast: any, file: string) {
  const imports = importsOf(ast)
  const { objects, locals } = moduleBindings(ast, imports, file)
  const taint = collectTaint(ast)
  const byNode = new WeakMap<any, FormMember>()
  const byRange = new Map<string, FormMember>()
  const imported = new Map<string, Slot | null>()

  const importSlot = (name: string): Slot | null => {
    if (imported.has(name)) return imported.get(name) ?? null
    const spec = imports.get(name)
    let slot: Slot | null = null
    if (spec && !spec.namespace) {
      const binding = definingExportOf(spec.source, spec.original, file)
      const exported =
        binding && binding.name !== "*" && !NODE_MODULES.test(binding.file)
          ? formBindingsIn(binding.file).get(binding.name)
          : null
      slot = exported ?? null
    }
    imported.set(name, slot)
    return slot
  }

  const slotOf = (name: string, scopes: Scope[]) =>
    lookup(scopes, name) ?? importSlot(name)

  const tainted = (name: string, member: string) => {
    const hit = taint.get(name)
    if (!hit) return false
    return hit === "all" || hit.has(member)
  }

  const copyTaint = (from: string, to: string) => {
    const hit = taint.get(from)
    if (!hit || from === to) return
    const current = taint.get(to)
    if (hit === "all" || current === "all") {
      taint.set(to, "all")
      return
    }
    const props = current ?? new Set<string>()
    for (const prop of hit) props.add(prop)
    taint.set(to, props)
  }

  const record = (
    element: any,
    slot: ValueSlot,
    member: string,
    wrapper: string
  ) => {
    if (!member || tainted(wrapper.slice(0, wrapper.lastIndexOf(".")), member))
      return
    const ref = (slot.kind === "field" ? slot.hook.field : slot.hook.form).get(
      member
    )
    if (!ref) return
    const found = { ref, wrapper }
    byNode.set(element, found)
    const key = rangeKey(element)
    if (key) byRange.set(key, found)
  }

  const hookFromCallee = (callee: any, scopes: Scope[]): FormHook | null => {
    callee = unwrap(callee)
    if (callee?.type === "Identifier") {
      const slot = slotOf(callee.name, scopes)
      return slot?.kind === "hook" ? slot.hook : null
    }
    if (
      callee?.type === "MemberExpression" &&
      !callee.computed &&
      callee.property?.name === "useAppForm"
    ) {
      return factoryHook(callee.object, scopes)
    }
    return null
  }

  const factoryHook = (object: any, scopes: Scope[]): FormHook | null => {
    object = unwrap(object)
    if (object?.type === "CallExpression" && !object.optional) {
      return readHook(object, file, imports, locals, objects)
    }
    if (object?.type === "Identifier") {
      const slot = slotOf(object.name, scopes)
      return slot?.kind === "factory" ? slot.hook : null
    }
    return null
  }

  const interpret = (expr: any, scopes: Scope[]): Slot | null => {
    expr = unwrap(expr)
    if (!expr) return null
    if (expr.type === "Identifier") {
      const slot = slotOf(expr.name, scopes)
      if (
        slot?.kind === "hook" ||
        slot?.kind === "factory" ||
        slot?.kind === "form" ||
        slot?.kind === "field"
      ) {
        return slot
      }
      return null
    }
    if (expr.type === "CallExpression" && !expr.optional) {
      const hook = hookFromCallee(expr.callee, scopes)
      return hook ? { kind: "form", hook } : null
    }
    if (
      expr.type === "MemberExpression" &&
      !expr.computed &&
      expr.property?.name === "useAppForm"
    ) {
      const hook = factoryHook(expr.object, scopes)
      return hook ? { kind: "hook", hook } : null
    }
    return null
  }

  const bindUseAppForm = (pattern: any, scope: Scope, hook: FormHook) => {
    for (const prop of pattern.properties ?? []) {
      if (prop.type !== "Property" || prop.computed) continue
      if (keyName(prop) !== "useAppForm") continue
      if (prop.value?.type !== "Identifier") continue
      scope.set(prop.value.name, { kind: "hook", hook })
    }
  }

  const visitDeclarator = (declarator: any, scopes: Scope[], kind: string) => {
    const scope = scopes[scopes.length - 1]
    const init = unwrap(declarator.init)
    const hook =
      kind === "const" && init?.type === "CallExpression" && !init.optional
        ? readHook(init, file, imports, locals, objects)
        : null
    for (const name of bindingNames(declarator.id)) scope.set(name, BLOCKED)
    visit(declarator.init, scopes)
    if (kind !== "const") return
    if (declarator.id?.type === "Identifier") {
      if (hook) scope.set(declarator.id.name, { kind: "factory", hook })
      else {
        const slot = interpret(init, scopes)
        if (slot) {
          scope.set(declarator.id.name, slot)
          if (init?.type === "Identifier")
            copyTaint(init.name, declarator.id.name)
        }
      }
      return
    }
    if (declarator.id?.type !== "ObjectPattern") return
    if (hook) {
      bindUseAppForm(declarator.id, scope, hook)
      return
    }
    if (init?.type === "Identifier") {
      const slot = slotOf(init.name, scopes)
      if (slot?.kind === "factory")
        bindUseAppForm(declarator.id, scope, slot.hook)
    }
  }

  const visitFunction = (
    fn: any,
    scopes: Scope[],
    fieldHook: FormHook | null
  ) => {
    for (const param of fn.params ?? []) {
      const value = param?.type === "AssignmentPattern" ? param.right : null
      if (value) visit(value, scopes)
    }
    const scope: Scope = new Map()
    const next = [...scopes, scope]
    if (fn.type !== "FunctionDeclaration" && fn.id?.name) {
      scope.set(fn.id.name, BLOCKED)
    }
    const params = fn.params ?? []
    params.forEach((param: any, index: number) => {
      const plain = param?.type === "Identifier"
      if (index === 0 && fieldHook && plain) {
        scope.set(param.name, { kind: "field", hook: fieldHook })
        return
      }
      for (const name of bindingNames(param)) scope.set(name, BLOCKED)
    })
    visit(fn.body, next)
  }

  const visitBlock = (body: any[], scopes: Scope[]) => {
    const scope: Scope = new Map()
    const next = [...scopes, scope]
    for (const statement of body) {
      const decl = declarationOf(statement)
      if (decl?.type === "FunctionDeclaration" && decl.id?.name) {
        scope.set(decl.id.name, BLOCKED)
      }
      if (decl?.type === "VariableDeclaration") {
        for (const declarator of decl.declarations ?? []) {
          for (const name of bindingNames(declarator.id))
            scope.set(name, BLOCKED)
        }
      }
    }
    for (const statement of body) visit(statement, next)
    return scope
  }

  const renderFunction = (node: any) => {
    const expr = unwrap(node)
    return isFunction(expr) ? expr : null
  }

  const ignorableChild = (node: any) => {
    if (node?.type === "JSXText") return !String(node.value ?? "").trim()
    if (node?.type === "JSXExpressionContainer") {
      const expr = node.expression
      return !expr || expr.type === "JSXEmptyExpression"
    }
    return false
  }

  const visitJSX = (element: any, scopes: Scope[]) => {
    const opening = element.openingElement
    const name = opening?.name
    let fieldHook: FormHook | null = null
    if (
      name?.type === "JSXMemberExpression" &&
      name.object?.type === "JSXIdentifier" &&
      name.property?.type === "JSXIdentifier"
    ) {
      const member = name.property.name as string
      const slot = slotOf(name.object.name, scopes)
      if (slot?.kind === "form" || slot?.kind === "field") {
        record(element, slot, member, `${name.object.name}.${member}`)
        if (
          member === "AppField" &&
          slot.kind === "form" &&
          slot.hook.formKnown &&
          !slot.hook.form.has("AppField")
        ) {
          fieldHook = slot.hook
        }
      }
    }
    let render: any = null
    let renderAttr = false
    for (const attr of opening?.attributes ?? []) {
      if (
        attr?.type === "JSXAttribute" &&
        (attr.name?.name === "children" || attr.name?.value === "children") &&
        attr.value?.type === "JSXExpressionContainer"
      ) {
        render = renderFunction(attr.value.expression)
        renderAttr = true
      }
    }
    for (const attr of opening?.attributes ?? []) {
      if (
        renderAttr &&
        (attr?.name?.name === "children" || attr?.name?.value === "children") &&
        render
      ) {
        visit(render, scopes, fieldHook)
      } else visit(attr, scopes)
    }
    const children = element.children ?? []
    if (!renderAttr) {
      const meaningful = children.filter((child: any) => !ignorableChild(child))
      const only =
        meaningful.length === 1 &&
        meaningful[0].type === "JSXExpressionContainer"
          ? renderFunction(meaningful[0].expression)
          : null
      for (const child of children) {
        if (
          only &&
          child?.type === "JSXExpressionContainer" &&
          unwrap(child.expression) === only
        ) {
          visit(only, scopes, fieldHook)
        } else visit(child, scopes)
      }
      return
    }
    for (const child of children) visit(child, scopes)
  }

  function visit(
    node: any,
    scopes: Scope[],
    fieldHook: FormHook | null = null
  ) {
    if (!node || typeof node.type !== "string") return
    if (isFunction(node)) {
      visitFunction(node, scopes, fieldHook)
      return
    }
    switch (node.type) {
      case "Program":
      case "BlockStatement":
      case "StaticBlock":
      case "TSModuleBlock":
        visitBlock(node.body ?? [], scopes)
        return
      case "VariableDeclaration":
        for (const declarator of node.declarations ?? []) {
          visitDeclarator(declarator, scopes, node.kind)
        }
        return
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement": {
        const scope: Scope = new Map()
        const next = [...scopes, scope]
        const decl = node.type === "ForStatement" ? node.init : node.left
        if (decl?.type === "VariableDeclaration") {
          for (const declarator of decl.declarations ?? []) {
            for (const name of bindingNames(declarator.id))
              scope.set(name, BLOCKED)
          }
        }
        if (node.type === "ForStatement") {
          visit(node.init, next)
          visit(node.test, next)
          visit(node.update, next)
        } else {
          visit(node.left, next)
          visit(node.right, next)
        }
        visit(node.body, next)
        return
      }
      case "CatchClause": {
        const scope: Scope = new Map()
        const next = [...scopes, scope]
        for (const name of bindingNames(node.param)) scope.set(name, BLOCKED)
        visit(node.body, next)
        return
      }
      case "JSXElement":
        visitJSX(node, scopes)
        return
      default:
        break
    }
    for (const key of Object.keys(node)) {
      if (key === "parent") continue
      const value = node[key]
      if (Array.isArray(value)) {
        for (const child of value) visit(child, scopes)
      } else if (value && typeof value.type === "string") visit(value, scopes)
    }
  }

  const program = visitBlock(ast.body ?? [], [])
  const bindings = new Map<string, HookSlot | FactorySlot>()
  for (const [name, slot] of program) {
    if (slot.kind === "hook" || slot.kind === "factory")
      bindings.set(name, slot)
  }
  return {
    bindings,
    index: {
      find(element: any) {
        const found = byNode.get(element)
        if (found) return found
        const key = rangeKey(element)
        return key ? (byRange.get(key) ?? null) : null
      },
    } satisfies FormMemberIndex,
  }
}

/**
 * Context detection using the Overleaf LaTeX lezer tree, combined with the regex
 * detector in shared/context-detector.ts (fallback when the tree isn't parsed that far).
 */
import type { EditorState } from '@codemirror/state'
import { syntaxTree } from '@codemirror/language'
import type { SyntaxNode } from '@lezer/common'
import { classifyEnv, detectContext, type DetectedContext } from './shared/context-detector'

const MATH_NODES = new Set(['EquationEnvironment', 'EquationArrayEnvironment', 'Math', 'InlineMath', 'DisplayMath'])
const DEF_NODES = new Set(['NewCommand', 'RenewCommand', 'NewEnvironment', 'RenewEnvironment', 'Def', 'Let', 'DefinitionArgument'])

function envName(node: SyntaxNode, state: EditorState): string | null {
  const begin = node.getChild('BeginEnv')
  const name = begin?.getChild('EnvNameGroup')?.getChild('OpenBrace')?.nextSibling
  if (!name || name.type.is('CloseBrace')) return null
  return state.sliceDoc(name.from, name.to)
}

export function detectFromTree(state: EditorState, pos: number): DetectedContext | null {
  let tree
  try {
    tree = syntaxTree(state)
  } catch {
    return null
  }
  if (!tree || tree.length < pos) return null
  let node: SyntaxNode | null = tree.resolveInner(pos, -1)
  if (node.type.is('Comment')) return { kind: 'prose', isCode: false }
  for (; node; node = node.parent) {
    if (node.type.is('$MathContainer') || MATH_NODES.has(node.name)) return { kind: 'math', isCode: true }
    if (node.name === 'TabularEnvironment') return { kind: 'tabular', env: 'tabular', isCode: true }
    if (DEF_NODES.has(node.name)) return { kind: 'macro-def', isCode: true }
    if (node.type.is('$Environment')) {
      const name = envName(node, state)
      const kind = name ? classifyEnv(name) : null
      if (kind && name) return { kind, env: name, isCode: true }
    }
  }
  return null
}

/** Combined detector: tree first (precise), regex as fallback/complement. */
export function detectAt(state: EditorState, pos: number): DetectedContext {
  const fromTree = detectFromTree(state, pos)
  if (fromTree?.isCode) return fromTree
  const head = state.doc.sliceString(0, Math.min(state.doc.length, 60_000))
  const beginDoc = head.indexOf('\\begin{document}')
  const before = state.doc.sliceString(Math.max(0, pos - 20_000), pos)
  const regex = detectContext(before, {
    hasDocumentclass: head.includes('\\documentclass'),
    beginDocumentOffset: beginDoc,
    cursorOffset: pos,
  })
  if (fromTree && fromTree.kind === 'prose' && !regex.isCode) return fromTree
  return regex
}

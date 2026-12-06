export interface InsertComponent { p: number; i: string; u?: boolean }
export interface DeleteComponent { p: number; d: string; u?: boolean }
export interface CommentComponent { p: number; c: string; t: string; u?: boolean }
export type Component = InsertComponent | DeleteComponent | CommentComponent
export type Op = Component[]
declare const text: {
  name: 'text'
  create(): string
  apply(snapshot: string, op: Op): string
  transform(op: Op, otherOp: Op, side: 'left' | 'right'): Op
  transformX(leftOp: Op, rightOp: Op): [Op, Op]
  compose(op1: Op, op2: Op): Op
  compress(op: Op): Op
  normalize(op: Op | Component): Op
  transformCursor(position: number, op: Op, side: 'left' | 'right'): number
  invert(op: Op): Op
  _append(newOp: Op, c: Component): void
  _tc(dest: Op, c: Component, otherC: Component, side: 'left' | 'right'): Op
}
export default text

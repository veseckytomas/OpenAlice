/**
 * One-Cancels-All (OCA) and bracket-linkage vocabulary. `ocaType` selects the
 * semantics TWS applies:
 *
 *   1 CANCEL_WITH_BLOCK   cancel the remaining orders, block partial overfill
 *   2 REDUCE_WITH_BLOCK   reduce the remaining orders' size, block overfill
 *   3 REDUCE_NON_BLOCK    reduce the remaining orders' size, allow overfill
 *
 * A group whose type is 0 does not link reliably (documented as ignored by TWS,
 * observed on paper linking like 3), so a dropped or unset link has to be
 * refused loudly rather than placed as an order the caller cannot predict.
 */

import { BrokerError } from './brokers/types.js'

/** The ocaType values TWS accepts (0 = unset, and never a valid request). */
export const OCA_TYPES = [1, 2, 3] as const

export type OcaType = (typeof OCA_TYPES)[number]

/** Validate a caller-supplied ocaType at the staging boundary. */
export function assertOcaType(value: number): OcaType {
  if (!(OCA_TYPES as readonly number[]).includes(value)) {
    throw new Error(
      `ocaType must be 1 (CANCEL_WITH_BLOCK), 2 (REDUCE_WITH_BLOCK) or 3 (REDUCE_NON_BLOCK); got ${String(value)}. ` +
      'Omit it to use the broker default.',
    )
  }
  return value as OcaType
}

/**
 * Validates a placement's `ocaType` against its `ocaGroup`. A type with no
 * group has nothing to apply to, and the caller meant a linked order.
 */
export function assertPlacementOcaType(value: number, ocaGroup: string | undefined): OcaType {
  const type = assertOcaType(value)
  if (!ocaGroup) {
    throw new Error(`ocaType ${type} needs an ocaGroup to apply to; set ocaGroup or omit ocaType.`)
  }
  return type
}

/**
 * Parses a caller-supplied `parentId` at the staging boundary. Coercing a
 * malformed id to `0` would rest the order standalone while the caller believes
 * it is bracket-attached, and `0` is exactly how IBKR spells "no parent", so a
 * non-positive id is refused rather than passed through.
 */
export function parseOrderLinkId(value: string | number, op: string): number {
  // `parseInt` stops at the first non-digit, so '12abc' and '1.9' would pass
  // as ids the caller never meant.
  const parsed = typeof value === 'number' ? value : (/^-?\d+$/.test(value.trim()) ? Number(value.trim()) : NaN)
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${op}: parentId must be a positive numeric order id; got ${JSON.stringify(value)}.`)
  }
  return parsed
}

/** The subset of Order fields that express OCA / bracket linkage. */
export interface OcaLinkageFields {
  ocaGroup?: string
  ocaType?: number
  parentId?: number
}

/** Names of the linkage fields set on an order or change set. */
function presentLinkageFields(fields: OcaLinkageFields): string[] {
  const present: string[] = []
  if (fields.ocaGroup) present.push('ocaGroup')
  if (fields.ocaType) present.push('ocaType')
  if (fields.parentId) present.push('parentId')
  return present
}

/**
 * Refuses OCA/bracket linkage on a broker that cannot express it. Call it
 * before the write's try/catch so the error propagates instead of folding into
 * a `{ success: false }` result.
 */
export function refuseOcaLinkage(brokerLabel: string, order: OcaLinkageFields): void {
  const present = presentLinkageFields(order)
  if (present.length === 0) return
  throw new BrokerError(
    'CONFIG',
    `${brokerLabel} has no One-Cancels-All / bracket-linkage primitive, so ${present.join(', ')} cannot be honored. ` +
    'Refusing rather than silently placing an UNLINKED order. Use an IBKR account for OCA linkage, ' +
    'or manage the exit legs explicitly.',
  )
}

/**
 * Refuses an attempt to revise OCA / bracket linkage on a working order: IBKR
 * answers 10327, or accepts the re-place and silently drops the group. Call it
 * before the modify's try/catch so the error propagates.
 */
export function refuseOcaRevision(brokerLabel: string, changes: OcaLinkageFields): void {
  const present = presentLinkageFields(changes)
  if (present.length === 0) return
  throw new BrokerError(
    'CONFIG',
    `${brokerLabel} rejects OCA / bracket revision on a working order (error 10327, ` +
    `"OCA group type revision is not allowed"), so ${present.join(', ')} cannot be modified in place. ` +
    'Refusing rather than sending a re-place the venue would accept while silently DROPPING the link. ' +
    'To link an ungrouped order, cancel it and re-place it with ocaGroup set at placement time (place the ' +
    'new leg with the group first so protection stays continuous). Do not cancel a leg that is already ' +
    'in a group: its partner is cancelled with it.',
  )
}

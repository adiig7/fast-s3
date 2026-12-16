import { conditions, nodes, results, root } from './generated/endpoint-rules.ts'
import { EndpointError } from './endpoint-functions.ts'
import type { RuleResult } from './endpoint-functions.ts'

export interface EndpointParameters {
  Bucket?: string | undefined
  Region?: string | undefined
  Endpoint?: string | undefined
  UseFIPS?: boolean | undefined
  UseDualStack?: boolean | undefined
  ForcePathStyle?: boolean | undefined
  Accelerate?: boolean | undefined
  UseGlobalEndpoint?: boolean | undefined
  UseObjectLambdaEndpoint?: boolean | undefined
  DisableAccessPoints?: boolean | undefined
  DisableMultiRegionAccessPoints?: boolean | undefined
  UseArnRegion?: boolean | undefined
  UseS3ExpressControlEndpoint?: boolean | undefined
  DisableS3ExpressSessionAuth?: boolean | undefined
}

const RESULT = 100_000_000

/** Evaluates the official S3 endpoint rules. The result must be cached by the caller. */
export function resolveEndpoint (parameters: EndpointParameters): RuleResult {
  const context = { ...parameters }
  let ref = root
  while (ref !== 1 && ref !== -1 && ref < RESULT) {
    const i = 3 * (Math.abs(ref) - 1)
    const value = conditions[nodes[i]](context)
    const matched = value === '' || Boolean(value)
    ref = matched === ref >= 0 ? nodes[i + 1] : nodes[i + 2]
  }
  // Index 0 is implicit in the encoding of the rules, and it means that nothing matched
  if (ref <= RESULT) throw new EndpointError('No matching endpoint')
  return results[ref - RESULT - 1](context)
}

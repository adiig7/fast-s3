import type { BaseClient } from './base-client.ts'
import type { Operation } from './operation.ts'
import type { PaginateOptions } from './types.ts'

export async function * paginate<I, O> (
  client: BaseClient,
  operation: Operation<I, O>,
  input: I,
  inputToken: string,
  outputToken: string,
  pageSize: string,
  options: PaginateOptions = {}
): AsyncGenerator<O, void, undefined> {
  const params: any = { ...input }
  params[pageSize] ??= options.pageSize
  let token: string | undefined = options.startingToken ?? params[inputToken]
  for (;;) {
    params[inputToken] = token
    const page: any = await client.send(operation, params, options)
    yield page
    const next: string | undefined = page[outputToken]
    // ListParts returns the marker of the last part also when there is nothing else
    if (!next || page.IsTruncated === false || (options.stopOnSameToken === true && next === token)) return
    token = next
  }
}

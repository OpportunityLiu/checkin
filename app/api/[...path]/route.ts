import { handle } from '@/lib/api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

async function dispatch(request: Request, ctx: { params: Promise<{ path: string[] }> }) {
  return handle(request, (await ctx.params).path)
}
export { dispatch as GET, dispatch as POST, dispatch as PUT, dispatch as DELETE }

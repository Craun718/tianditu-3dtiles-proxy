import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { decodeTerrain, maxPayload, rectangle, size, terrainGlb, tileCenter } from './terrain.ts'

import { quantizedMesh, terrainSchema, terrainSubtree } from './terrain-formats.ts'
import type { Context } from 'hono'

const radians = Math.PI / 180
const skirtDepth = 100

interface TerrainAppOptions {
  terrainMaxLevel?: number
  token?: string
  fetchTile?: typeof fetch
}

type TileAddress = [z: number, x: number, y: number]

function parseAddress(z: string, x: string, y: string): TileAddress | undefined {
  if (![z, x, y].every(value => /^(0|[1-9]\d*)$/.test(value))) return
  const [level, column, row] = [z, x, y].map(Number)
  if (![level, column, row].every(Number.isSafeInteger)) return
  const rows = 2 ** level
  if (column >= 2 * rows || row >= rows) return
  const [west, south, east, north] = rectangle(level, column, row)
  if (west >= east || south >= north) return
  return [level, column, row]
}

function resolution(z: number) {
  return Math.PI * 6378137 / (2 ** z * 149)
}

function boundingVolume(address: TileAddress) {
  return { region: [...rectangle(...address).map(value => value * radians), -2000 - skirtDepth, 10000] }
}

function externalTile(address: TileAddress, base: string) {
  const [z, x, y] = address
  return {
    boundingVolume: boundingVolume(address),
    geometricError: 2 * resolution(z),
    content: { uri: `${base}${z}/${x}/${y}.json` },
  }
}

function tileRoot(address: TileAddress) {
  const [z, x, y] = address
  const center = tileCenter(rectangle(...address))
  const parentCenter = z === 0
    ? [0, 0, 0]
    : tileCenter(rectangle(z - 1, Math.floor(x / 2), Math.floor(y / 2)))
  const [dx, dy, dz] = center.map((value, axis) => value - parentCenter[axis])

  return {
    boundingVolume: boundingVolume(address),
    geometricError: resolution(z),
    refine: 'REPLACE',
    transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, dx, dy, dz, 1],
    content: { uri: `${y}.glb` },
    children: [0, 1, 2, 3]
      .map(i => [String(z + 1), String(2 * x + i % 2), String(2 * y + Math.floor(i / 2))] as const)
      .map(([level, column, row]) => parseAddress(level, column, row))
      .filter(address => address !== undefined)
      .map(address => externalTile(address, '../../')),
  }
}

async function readPayload(response: Response) {
  if (!response.body) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let length = 0
  for await (const chunk of response.body) {
    length += chunk.length
    if (length > maxPayload) throw new Error('Upstream tile exceeds size limit')
    chunks.push(chunk)
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, length)
}

const asset = { version: '1.1' }
const flatGrid = new Float32Array(size ** 2)

export function createTerrainApp({
  token, fetchTile = globalThis.fetch, terrainMaxLevel = 14,
}: TerrainAppOptions = {}) {
  if (!Number.isInteger(terrainMaxLevel) || terrainMaxLevel < 4 || terrainMaxLevel > 22) {
    throw new RangeError('TERRAIN_MAX_LEVEL must be an integer from 4 to 22')
  }
  const app = new Hono()
  const rootAddresses: TileAddress[] = [[0, 0, 0], [0, 1, 0]]
  const pending = new Map<string, Promise<TileResult>>()

  type TileResult =
    | { status: 200; heights: Float32Array }
    | { status: 404 }
    | { status: 503 | 504 }
    | { status: 502; upstreamStatus?: number }

  async function loadTile(url: URL): Promise<TileResult> {
    const signal = AbortSignal.timeout(10_000)
    try {
      const upstream = await fetchTile(url, { signal, redirect: 'error' })
      if (!upstream.ok) {
        await upstream.body?.cancel()
        if (upstream.status === 404) return { status: 404 }
        return { status: 502, upstreamStatus: upstream.status }
      }
      if (upstream.status === 204) return { status: 404 }
      const payload = await readPayload(upstream)
      if (payload.length === 0) return { status: 404 }
      return { status: 200, heights: await decodeTerrain(payload) }
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === 'TimeoutError')) return { status: 504 }
      return { status: 502 }
    }
  }

  app.use('*', cors())
  app.get('/tileset.json', c => c.json({
    asset,
    geometricError: 4 * resolution(0),
    root: {
      boundingVolume: { sphere: [0, 0, 0, 6388137] },
      geometricError: 4 * resolution(0),
      refine: 'REPLACE',
      children: rootAddresses.map(address => externalTile(address, 'tiles/')),
    },
  }))

  app.get('/tiles/:z/:x/:file', async c => {
    const { z, x, file } = c.req.param()
    const match = /^(0|[1-9]\d*)\.(json|glb)$/.exec(file)
    if (!match) return c.notFound()
    const [, y, extension] = match
    const address = parseAddress(z, x, y)
    if (!address) return c.notFound()
    const [level] = address
    const respond = (heights: Float32Array) => {
      if (extension === 'json') {
        return c.json({ asset, geometricError: 2 * resolution(level), root: tileRoot(address) })
      }
      const { chunks, byteLength } = terrainGlb(rectangle(...address), heights, skirtDepth)
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk)
          controller.close()
        },
      })
      return c.body(body, 200, {
        'Content-Type': 'model/gltf-binary',
        'Content-Length': String(byteLength),
      })
    }
    const result = await sourceGrid(address)
    if (result.status === 200) return respond(result.heights)
    return upstreamError(c, result)
  })

  const meshPath = '/terrain/quantized-mesh'
  app.get(`${meshPath}/layer.json`, c => c.json({
    tilejson: '2.1.0',
    version: '1.0.0',
    format: 'quantized-mesh-1.0',
    projection: 'EPSG:4326',
    scheme: 'tms',
    bounds: [-180, -90, 180, 90],
    minzoom: 0,
    maxzoom: terrainMaxLevel,
    tiles: ['{z}/{x}/{y}.terrain'],
    available: Array.from({ length: terrainMaxLevel + 1 }, (_, level) => [{
      startX: 0, startY: 0, endX: 2 ** (level + 1) - 1, endY: 2 ** level - 1,
    }]),
  }))
  app.get(`${meshPath}/:z/:x/:file`, async c => {
    const { z, x, file } = c.req.param()
    const match = /^(0|[1-9]\d*)\.terrain$/.exec(file)
    const address = match && parseAddress(z, x, match[1])
    if (!address || address[0] > terrainMaxLevel) return c.notFound()
    const [level, column, tmsRow] = address
    const northAddress: TileAddress = [level, column, 2 ** level - 1 - tmsRow]
    const result = await sourceGrid(northAddress)
    if (result.status !== 200) return upstreamError(c, result)
    return c.body(quantizedMesh(rectangle(...northAddress), result.heights), 200, {
      'Content-Type': 'application/vnd.quantized-mesh',
    })
  })

  const glbPath = '/terrain/3dtiles'
  app.get(`${glbPath}/tileset.json`, c => c.json({
    asset,
    schema: terrainSchema,
    geometricError: 2 * resolution(0),
    root: {
      boundingVolume: { sphere: [0, 0, 0, 6388137] },
      geometricError: 2 * resolution(0),
      refine: 'REPLACE',
      children: rootAddresses.map((address, hemisphere) => ({
        boundingVolume: boundingVolume(address),
        geometricError: resolution(0),
        refine: 'REPLACE',
        content: { uri: `${hemisphere}/{level}/{x}/{y}.glb` },
        implicitTiling: {
          subdivisionScheme: 'QUADTREE',
          subtreeLevels: 1,
          availableLevels: terrainMaxLevel + 1,
          subtrees: { uri: `${hemisphere}/{level}/{x}/{y}.subtree` },
        },
      })),
    },
  }))
  app.get(`${glbPath}/:hemisphere/:z/:x/:file`, async c => {
    const { hemisphere, z, x, file } = c.req.param()
    const match = /^(0|[1-9]\d*)\.(glb|subtree)$/.exec(file)
    if (!match || !/^[01]$/.test(hemisphere)) return c.notFound()
    const implicit = parseAddress(z, x, match[1])
    if (!implicit || implicit[0] > terrainMaxLevel || implicit[1] >= 2 ** implicit[0]) return c.notFound()
    const [level, localColumn, tmsRow] = implicit
    const rows = 2 ** level
    const address: TileAddress = [level, Number(hemisphere) * rows + localColumn, rows - 1 - tmsRow]
    const result = await sourceGrid(address)
    if (result.status !== 200) return upstreamError(c, result)
    const bounds = rectangle(...address)
    if (match[2] === 'subtree') {
      return c.body(terrainSubtree(bounds, result.heights, level < terrainMaxLevel), 200, {
        'Content-Type': 'application/octet-stream',
      })
    }
    const { chunks, byteLength } = terrainGlb(bounds, result.heights)
    return c.body(Buffer.concat(chunks, byteLength), 200, { 'Content-Type': 'model/gltf-binary' })
  })

  return app

  function sourceGrid([level, column, row]: TileAddress): Promise<TileResult> {
    // The original GeoTerrainProvider supplies zero-height geometry at these coarse levels.
    if (level < 5) return Promise.resolve({ status: 200, heights: flatGrid })
    if (!token) return Promise.resolve({ status: 503 })

    const key = `${level}/${column}/${row}`
    let tile = pending.get(key)
    if (!tile) {
      const host = `t${(column % 8 + row % 8) % 8}.tianditu.gov.cn`
      const url = new URL('/mapservice/swdx', `https://${host}`)
      url.search = new URLSearchParams({
        T: 'elv_c', x: String(column), y: String(row), l: String(level + 1), tk: token,
      }).toString()
      tile = loadTile(url).finally(() => pending.delete(key))
      pending.set(key, tile)
    }
    return tile
  }

  function upstreamError(c: Context, result: Exclude<TileResult, { status: 200 }>) {
    if (result.status === 404) return c.notFound()
    if (result.status === 503) return c.json({ error: 'TIANDITU_TOKEN is required' }, 503)
    if (result.status === 504) return c.json({ error: 'TianDiTu request timed out' }, 504)
    if ('upstreamStatus' in result) {
      return c.json({ error: 'TianDiTu rejected the request', upstreamStatus: result.upstreamStatus }, 502)
    }
    return c.json({ error: 'Failed to fetch or decode TianDiTu tile' }, 502)
  }
}

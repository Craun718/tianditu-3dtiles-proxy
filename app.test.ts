import assert from 'node:assert/strict'
import test from 'node:test'
import { deflateSync } from 'node:zlib'
import { createTerrainApp } from './app.ts'
import { decodeTerrain, rectangle, tileCenter } from './terrain.ts'

test('serves the global tileset and converts a compressed upstream tile to GLB', async () => {
  const raw = Buffer.alloc(150 * 150 * 2)
  for (let offset = 0; offset < raw.length; offset += 2) raw.writeUInt16LE(512, offset)
  let upstreamRequests = 0
  const app = createTerrainApp({
    token: 'test-key',
    fetchTile: async (input, init) => {
      upstreamRequests++
      assert.ok(input instanceof URL)
      const url = input
      assert.equal(url.hostname, 't2.tianditu.gov.cn')
      const headers = new Headers(init?.headers)
      assert.match(headers.get('User-Agent') ?? '', /^Mozilla\/5\.0/)
      assert.match(headers.get('Accept') ?? '', /image\/tile/)
      assert.match(headers.get('Accept-Language') ?? '', /zh-CN/)
      assert.deepEqual(Object.fromEntries(url.searchParams), {
        T: 'elv_c', x: '101', y: '21', l: '7', tk: 'test-key',
      })
      return new Response(deflateSync(raw))
    },
  })
  const { asset, root } = await (await app.request('/tileset.json')).json()
  assert.equal(asset.version, '1.1')
  assert.equal(root.refine, 'REPLACE')
  assert.deepEqual(root.children.map((child: { content: { uri: string } }) => child.content.uri), [
    'tiles/0/0/0.json', 'tiles/0/1/0.json',
  ])
  const hemisphere = await (await app.request('/tiles/0/1/0.json')).json()
  const childUri = new URL(hemisphere.root.children[0].content.uri, 'http://localhost/tiles/0/1/0.json')
  assert.equal(childUri.pathname, '/tiles/1/2/0.json')
  const child = (await (await app.request(childUri)).json()).root
  const center = tileCenter(rectangle(1, 2, 0))
  center.forEach((value, axis) => {
    assert.ok(Math.abs(hemisphere.root.transform[12 + axis] + child.transform[12 + axis] - value) < 1e-7)
  })

  const tileUrl = new URL('http://localhost/tiles/6/101/21.json')
  const tile = (await (await app.request(tileUrl)).json()).root
  const response = await app.request(new URL(tile.content.uri, tileUrl))
  assert.equal(upstreamRequests, 1)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Content-Type'), 'model/gltf-binary')
  const glb = Buffer.from(await response.arrayBuffer())
  assert.equal(glb.toString('ascii', 0, 4), 'glTF')
  assert.equal(glb.readUInt32LE(8), glb.length)
  assert.equal(response.headers.get('Content-Length'), String(glb.length))
  const jsonEnd = 20 + glb.readUInt32LE(12)
  const gltf = JSON.parse(glb.toString('utf8', 20, jsonEnd))
  assert.equal(gltf.accessors[0].count, 150 ** 2 + 4 * 149)
  assert.equal(gltf.buffers[0].byteLength, glb.length - jsonEnd - 8)
  const position = [0, 4, 8].map(offset => glb.readFloatLE(jsonEnd + 8 + offset))
  const [cx, cy, cz] = tileCenter(rectangle(6, 101, 21))
  const [x, y, z] = [cx + position[0], cy - position[2], cz + position[1]]
  assert.ok(Math.abs(Math.atan2(y, x) * 180 / Math.PI - 104.0625) < 1e-6)
  assert.ok(z > cz)
})

test('uses the fixed Tianditu shard when terrain balancing is disabled', async () => {
  for (const [upstreamHost, expectedHost] of [
    ['t5.tianditu.gov.cn', 't5.tianditu.gov.cn'],
    ['tiles.example.com', 't0.tianditu.gov.cn'],
  ]) {
    const hosts: string[] = []
    const app = createTerrainApp({
      token: 'test-key',
      loadBalance: false,
      upstreamHost,
      fetchTile: async input => {
        assert.ok(input instanceof URL)
        hosts.push(input.hostname)
        return new Response(null, { status: 204 })
      },
    })
    assert.equal((await app.request('/tiles/6/101/21.glb')).status, 404)
    assert.equal((await app.request('/tiles/6/102/21.glb')).status, 404)
    assert.deepEqual(hosts, [expectedHost, expectedHost])
  }
})

test('rejects out-of-range tiles, missing credentials and malformed upstream data', async () => {
  const app = createTerrainApp()
  assert.equal((await app.request('/tiles/6/128/21.glb')).status, 404)
  assert.equal((await app.request('/tiles/6/101/21.glb')).status, 503)
  const broken = createTerrainApp({ token: 'test', fetchTile: async () => new Response('error') })
  assert.equal((await broken.request('/tiles/6/101/21.glb')).status, 502)
  const raw = Buffer.alloc(150 * 150 * 4)
  raw.writeFloatLE(-25.5)
  assert.equal((await decodeTerrain(deflateSync(raw)))[0], -25.5)
})

test('requests tiles beyond the previous regional and level limits', async () => {
  const app = createTerrainApp({
    token: 'test-key',
    fetchTile: async input => {
      assert.ok(input instanceof URL)
      assert.equal(input.searchParams.get('l'), '13')
      return new Response(null, { status: 204 })
    },
  })
  assert.equal((await app.request('/tiles/12/17/20.json')).status, 404)
  assert.equal((await app.request('/tiles/12/17/20.glb')).status, 404)
})

test('coalesces overlapping JSON and GLB lookups and releases failed lookups', async () => {
  const payload = deflateSync(Buffer.alloc(150 ** 2 * 2))
  let completeFirst!: (response: Response) => void
  const first = new Promise<Response>(resolve => { completeFirst = resolve })
  let upstreamRequests = 0
  const app = createTerrainApp({
    token: 'test',
    fetchTile: async () => ++upstreamRequests === 1 ? first : new Response(payload),
  })
  const json = app.request('/tiles/6/101/21.json')
  const glb = app.request('/tiles/6/101/21.glb')
  completeFirst(new Response(null, { status: 429 }))
  for (const response of await Promise.all([json, glb])) {
    assert.equal(response.status, 502)
    assert.equal((await response.json()).upstreamStatus, 429)
  }
  assert.equal(upstreamRequests, 1)
  assert.equal((await app.request('/tiles/6/101/21.glb')).status, 200)
  assert.equal(upstreamRequests, 2)
})

test('cancels oversized upstream bodies and rejects oversized decompressed grids', async () => {
  let cancelled = false
  const oversized = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new Uint8Array(70 * 1024)) },
    cancel() { cancelled = true },
  })
  const app = createTerrainApp({ token: 'test', fetchTile: async () => new Response(oversized) })
  assert.equal((await app.request('/tiles/6/101/21.json')).status, 502)
  assert.equal(cancelled, true)
  await assert.rejects(decodeTerrain(deflateSync(Buffer.alloc(150 ** 2 * 4 + 1))))
})

test('preserves the upstream not-found and timeout responses', async () => {
  const app = createTerrainApp({
    token: 'test',
    fetchTile: async () => new Response(null, { status: 404 }),
  })
  assert.equal((await app.request('/tiles/6/101/21.json')).status, 404)

  const timeout = createTerrainApp({
    token: 'test',
    fetchTile: async () => { throw new DOMException('Timed out', 'TimeoutError') },
  })
  assert.equal((await timeout.request('/tiles/6/101/21.glb')).status, 504)
})

const mesh = '/terrain/quantized-mesh'
const implicit = '/terrain/3dtiles'

async function heightRange(response: Response) {
  assert.equal(response.status, 200)
  const bytes = Buffer.from(await response.arrayBuffer())
  return [bytes.readFloatLE(24), bytes.readFloatLE(28)]
}

test('advertises both hemispheres and enforces the configured maximum level', async () => {
  assert.throws(() => createTerrainApp({ terrainMaxLevel: 4.5 }), /TERRAIN_MAX_LEVEL/)
  assert.throws(() => createTerrainApp({ terrainMaxLevel: 23 }), /TERRAIN_MAX_LEVEL/)
  const defaults = await (await createTerrainApp().request(`${mesh}/layer.json`)).json()
  assert.equal(defaults.available.length, 15)
  const app = createTerrainApp({ terrainMaxLevel: 4 })
  const layer = await (await app.request(`${mesh}/layer.json`)).json()
  assert.equal(layer.scheme, 'tms')
  assert.deepEqual(layer.available[0], [{ startX: 0, startY: 0, endX: 1, endY: 0 }])
  assert.deepEqual(layer.available[4], [{ startX: 0, startY: 0, endX: 31, endY: 15 }])
  const manifest = await (await app.request(`${implicit}/tileset.json`)).json()
  assert.deepEqual(manifest.root.children.map((child: { content: { uri: string } }) => child.content.uri), [
    '0/{level}/{x}/{y}.glb', '1/{level}/{x}/{y}.glb',
  ])
  for (const [level, childAvailability] of [[3, 1], [4, 0]]) {
    const response = await app.request(`${implicit}/1/${level}/0/0.subtree`)
    assert.equal(response.status, 200)
    const data = Buffer.from(await response.arrayBuffer())
    assert.equal(data.toString('ascii', 0, 4), 'subt')
    const end = 24 + Number(data.readBigUInt64LE(8))
    const subtree = JSON.parse(data.toString('utf8', 24, end))
    assert.equal(subtree.childSubtreeAvailability.constant, childAvailability)
    assert.equal(data.readFloatLE(end), 0)
  }
  for (const path of [
    `${mesh}/5/0/0.terrain`, `${mesh}/4/32/0.terrain`, `${mesh}/4/0/16.terrain`,
    `${implicit}/0/5/0/0.subtree`, `${implicit}/1/5/0/0.glb`, `${implicit}/0/4/16/0.glb`,
  ]) assert.equal((await app.request(path)).status, 404, path)
  for (const column of [0, 1]) assert.deepEqual(await heightRange(await app.request(`${mesh}/0/${column}/0.terrain`)), [0, 0])
})

test('maps TMS coordinates and reuses decoded grids across serial format requests', async () => {
  const addresses: string[][] = []
  const payload = deflateSync(Buffer.alloc(150 ** 2 * 2))
  const app = createTerrainApp({
    token: 'test',
    fetchTile: async input => {
      assert.ok(input instanceof URL)
      addresses.push(['l', 'x', 'y'].map(key => input.searchParams.get(key)!))
      return new Response(payload)
    },
  })
  for (const [hemisphere, column, row, tms] of [[0, 4, 31, 0], [1, 36, 0, 31]]) {
    for (const path of [
      `/tiles/5/${column}/${row}.json`,
      `${implicit}/${hemisphere}/5/4/${tms}.subtree`,
      `${implicit}/${hemisphere}/5/4/${tms}.glb`,
      `${mesh}/5/${column}/${tms}.terrain`,
    ]) {
      const response = await app.request(path)
      assert.equal(response.status, 200)
      const body = await response.arrayBuffer()
      if (path.endsWith('.glb')) {
        assert.equal(response.headers.get('Content-Length'), String(body.byteLength))
      }
    }
  }
  assert.deepEqual(addresses, [['6', '4', '31'], ['6', '36', '0']])
})

test('expires decoded grids 30 seconds after loading despite intervening hits', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  let requests = 0
  const payload = deflateSync(Buffer.alloc(150 ** 2 * 2))
  const app = createTerrainApp({
    token: 'test',
    fetchTile: async () => {
      requests++
      return new Response(payload)
    },
  })
  const path = '/tiles/6/101/21.json'
  for (now of [0, 29_999]) assert.equal((await app.request(path)).status, 200)
  assert.equal(requests, 1)
  now = 30_000
  assert.equal((await app.request(path)).status, 200)
  assert.equal(requests, 2)
})

test('evicts the least recently used decoded grid at the 128 MiB budget', async t => {
  t.mock.method(performance, 'now', () => 0)
  const capacity = Math.floor(128 * 1024 * 1024 / (150 ** 2 * 4))
  const fetched: string[] = []
  const payload = deflateSync(Buffer.alloc(150 ** 2 * 2))
  const app = createTerrainApp({
    token: 'test',
    fetchTile: async input => {
      assert.ok(input instanceof URL)
      fetched.push(input.searchParams.get('x')!)
      return new Response(payload)
    },
  })
  async function request(column: number) {
    assert.equal((await app.request(`/tiles/10/${column}/0.json`)).status, 200)
  }
  for (let column = 0; column < capacity; column++) await request(column)
  await request(0)
  await request(capacity)
  await request(0)
  assert.equal(fetched.length, capacity + 1)
  await request(1)
  assert.deepEqual(fetched.slice(capacity), [String(capacity), '1'])
})

test('returns missing tiles without requesting ancestors', async () => {
  const paths = [
    `${mesh}/8/273/218.terrain`,
    `${implicit}/1/8/17/218.subtree`,
    `${implicit}/1/8/17/218.glb`,
    '/tiles/8/273/37.json',
    '/tiles/8/273/37.glb',
  ]
  for (const missing of [
    () => new Response(null, { status: 404 }),
    () => new Response(null, { status: 204 }),
    () => new Response(null),
    () => new Response(''),
  ]) {
    const seen: string[] = []
    const app = createTerrainApp({
      token: 'test',
      fetchTile: async input => {
        assert.ok(input instanceof URL)
        const { l, x, y } = Object.fromEntries(input.searchParams)
        seen.push(`${l}/${x}/${y}`)
        return missing()
      },
    })
    const responses = await Promise.all(paths.map(path => app.request(path)))
    responses.forEach(response => assert.equal(response.status, 404))
    assert.deepEqual(seen, ['9/273/37'])
    assert.equal((await app.request(paths[0])).status, 404)
    assert.deepEqual(seen, ['9/273/37', '9/273/37'])
  }
})

test('preserves upstream failures on both terrain routes', async () => {
  for (const path of [`${mesh}/5/0/31.terrain`, `${implicit}/0/5/0/31.glb`]) {
    assert.equal((await createTerrainApp().request(path)).status, 503)
    const cases = [
      [502, async () => new Response('corrupt')],
      [502, async () => new Response(null, { status: 403 })],
      [504, async () => { throw new DOMException('Timed out', 'TimeoutError') }],
    ] as const
    for (const [status, fetchTile] of cases) {
      const response = await createTerrainApp({ token: 'test', fetchTile }).request(path)
      assert.equal(response.status, status)
    }
  }
})

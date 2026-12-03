import { endianness } from 'node:os'
import { promisify } from 'node:util'
import { unzip as unzipCallback } from 'node:zlib'

export const size = 150
const sampleCount = size * size
export const eccentricitySquared = 0.0066943799901413165
const unzip = promisify(unzipCallback)
const littleEndian = endianness() === 'LE'

// 顺时针遍历四边，每个角点只取一次，供服务端生成闭合裙边。
const edge: number[] = []
for (let i = 0; i < size - 1; i++) edge.push(i)
for (let i = 0; i < size - 1; i++) edge.push(i * size + size - 1)
for (let i = size - 1; i > 0; i--) edge.push((size - 1) * size + i)
for (let i = size - 1; i > 0; i--) edge.push(i * size)

const vertexCount = sampleCount + edge.length
const indexCount = 6 * ((size - 1) ** 2 + edge.length)
const indices = Buffer.alloc(indexCount * 2)
{
  let offset = 0
  function triangle(a: number, b: number, c: number) {
    offset = indices.writeUInt16LE(a, offset)
    offset = indices.writeUInt16LE(b, offset)
    offset = indices.writeUInt16LE(c, offset)
  }

  for (let row = 0; row < size - 1; row++) {
    for (let col = 0; col < size - 1; col++) {
      const a = row * size + col
      triangle(a, a + size, a + 1)
      triangle(a + 1, a + size, a + size + 1)
    }
  }
  edge.forEach((a, i) => {
    const next = (i + 1) % edge.length
    const b = edge[next]
    triangle(a, b, sampleCount + i)
    triangle(b, sampleCount + next, sampleCount + i)
  })
}
export const maxPayload = 128 * 1024
const radians = Math.PI / 180

export type Bounds = [west: number, south: number, east: number, north: number]

export function rectangle(z: number, x: number, y: number): Bounds {
  const span = 180 / 2 ** z
  return [-180 + x * span, 90 - (y + 1) * span, -180 + (x + 1) * span, 90 - y * span]
}

export function ecef(lon: number, lat: number, height: number): [number, number, number] {
  const sinLat = Math.sin(lat)
  const primeVertical = 6378137 / Math.sqrt(1 - eccentricitySquared * sinLat ** 2)
  const radius = (primeVertical + height) * Math.cos(lat)
  return [
    radius * Math.cos(lon),
    radius * Math.sin(lon),
    (primeVertical * (1 - eccentricitySquared) + height) * sinLat,
  ]
}

export function tileCenter(bounds: Bounds) {
  const [west, south, east, north] = bounds
  return ecef((west + east) * radians / 2, (south + north) * radians / 2, 0)
}

export async function decodeTerrain(compressed: Uint8Array) {
  const data = await unzip(compressed, { maxOutputLength: sampleCount * 4 })
  if (data.length !== sampleCount * 2 && data.length !== sampleCount * 4) {
    throw new Error('Unexpected TianDiTu elevation grid size')
  }
  // 每个高程采样是小端无符号 16 位整数或小端 32 位浮点数。
  const stride = data.length / sampleCount
  const heights = new Float32Array(sampleCount)
  for (let index = 0; index < heights.length; index++) {
    const offset = index * stride
    const height = stride === 2 ? data.readUInt16LE(offset) : data.readFloatLE(offset)
    heights[index] = height >= -2000 && height <= 10000 ? height : 0
  }
  return heights
}

export const gridEdges = [
  Array.from({ length: size }, (_, i) => (size - 1 - i) * size),
  Array.from({ length: size }, (_, i) => sampleCount - 1 - i),
  Array.from({ length: size }, (_, i) => i * size + size - 1),
  Array.from({ length: size }, (_, i) => i),
]

const surfaceIndexBytes = 12 * (size - 1) ** 2
const terrainIndices = Buffer.alloc(surfaceIndexBytes + gridEdges.length * size * 2)
indices.copy(terrainIndices, 0, 0, surfaceIndexBytes)
// Put the vertex opposite a tile edge first so Cesium computes its zero
// barycentric weight directly when sampling exactly on that edge.
function rotateTerrainTriangle(offset: number, first: number) {
  const triangle = [0, 2, 4].map(i => terrainIndices.readUInt16LE(offset + i))
  for (let i = 0; i < 3; i++) {
    terrainIndices.writeUInt16LE(triangle[(first + i) % 3], offset + i * 2)
  }
}
for (let i = 0; i < size - 1; i++) {
  rotateTerrainTriangle(i * (size - 1) * 12, 2)
  rotateTerrainTriangle((i * (size - 1) + size - 2) * 12 + 6, 1)
  if (i > 0) rotateTerrainTriangle(i * 12, 1)
}
gridEdges.flat().forEach((index, i) => terrainIndices.writeUInt16LE(index, surfaceIndexBytes + i * 2))

export function terrainGlb(bounds: Bounds, heights: Float32Array, skirtDepth?: number) {
  // 省略裙边深度时只输出地表和边缘索引，由 Cesium 地形 Provider 生成裙边。
  const clientSkirts = skirtDepth === undefined
  const count = clientSkirts ? sampleCount : vertexCount
  const positionBytes = count * 12
  const indexBuffer = clientSkirts ? terrainIndices : indices
  const [west, south, east, north] = bounds.map(value => value * radians)
  const [cx, cy, cz] = tileCenter(bounds)
  const positions = new Float32Array(count * 3)
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  const sinLon = new Float64Array(size)
  const cosLon = new Float64Array(size)
  const sinLat = new Float64Array(size)
  const cosLat = new Float64Array(size)
  const primeVertical = new Float64Array(size)
  const polarRadius = new Float64Array(size)

  for (let i = 0; i < size; i++) {
    const lon = west + (east - west) * i / (size - 1)
    const lat = north + (south - north) * i / (size - 1)
    sinLon[i] = Math.sin(lon)
    cosLon[i] = Math.cos(lon)
    sinLat[i] = Math.sin(lat)
    cosLat[i] = Math.cos(lat)
    primeVertical[i] = 6378137 / Math.sqrt(1 - eccentricitySquared * sinLat[i] ** 2)
    polarRadius[i] = primeVertical[i] * (1 - eccentricitySquared)
  }

  function writeVertex(vertex: number, row: number, col: number, height: number) {
    const radius = (primeVertical[row] + height) * cosLat[row]
    const offset = vertex * 3
    // 3D Tiles converts glTF Y-up to Z-up before applying the tile transform.
    const x = positions[offset] = Math.fround(radius * cosLon[col] - cx)
    const y = positions[offset + 1] = Math.fround((polarRadius[row] + height) * sinLat[row] - cz)
    const z = positions[offset + 2] = Math.fround(cy - radius * sinLon[col])
    min[0] = Math.min(min[0], x)
    min[1] = Math.min(min[1], y)
    min[2] = Math.min(min[2], z)
    max[0] = Math.max(max[0], x)
    max[1] = Math.max(max[1], y)
    max[2] = Math.max(max[2], z)
  }

  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      const sample = row * size + col
      writeVertex(sample, row, col, heights[sample])
    }
  }
  if (skirtDepth !== undefined) {
    edge.forEach((sample, i) => {
      writeVertex(sampleCount + i, Math.floor(sample / size), sample % size, heights[sample] - skirtDepth)
    })
  }

  const binaryLength = positionBytes + indexBuffer.length
  const gltf = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [clientSkirts ? {
      mesh: 0,
      // Cesium applies Y-up to Z-up after the node matrix, including its translation.
      matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, cx, cz, -cy, 1],
    } : { mesh: 0 }],
    meshes: [{ primitives: [{
      attributes: { POSITION: 0 },
      indices: 1,
      ...(clientSkirts
        ? { extensions: { CESIUM_tile_edges: { left: 2, bottom: 3, right: 4, top: 5 } } }
        : { material: 0 }),
    }] }],
    ...(clientSkirts ? { extensionsUsed: ['CESIUM_tile_edges'] } : {}),
    materials: clientSkirts ? undefined : [{ doubleSided: true, pbrMetallicRoughness: { baseColorFactor: [0.62, 0.66, 0.57, 1], metallicFactor: 0, roughnessFactor: 1 } }],
    buffers: [{ byteLength: binaryLength }],
    bufferViews: [
      { buffer: 0, byteLength: positionBytes, target: 34962 },
      { buffer: 0, byteOffset: positionBytes, byteLength: clientSkirts ? surfaceIndexBytes : indices.length, target: 34963 },
      ...(clientSkirts ? gridEdges.map((_, i) => ({
        buffer: 0, byteOffset: positionBytes + surfaceIndexBytes + i * size * 2, byteLength: size * 2,
      })) : []),
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count, type: 'VEC3', min, max },
      { bufferView: 1, componentType: 5123, count: clientSkirts ? surfaceIndexBytes / 2 : indexCount, type: 'SCALAR' },
      ...(clientSkirts ? gridEdges.map((_, i) => ({
        bufferView: i + 2, componentType: 5123, count: size, type: 'SCALAR',
      })) : []),
    ],
  }
  const json = Buffer.from(JSON.stringify(gltf))
  const jsonLength = Math.ceil(json.length / 4) * 4
  const byteLength = 28 + jsonLength + binaryLength
  const header = Buffer.allocUnsafe(28 + jsonLength)
  header.write('glTF')
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(byteLength, 8)
  header.writeUInt32LE(jsonLength, 12)
  header.write('JSON', 16)
  json.copy(header, 20)
  header.fill(32, 20 + json.length, 20 + jsonLength)
  header.writeUInt32LE(binaryLength, 20 + jsonLength)
  header.write('BIN\0', 24 + jsonLength)

  const vertices = Buffer.from(positions.buffer)
  if (!littleEndian) vertices.swap32()
  return { byteLength, chunks: [header, vertices, indexBuffer] }
}

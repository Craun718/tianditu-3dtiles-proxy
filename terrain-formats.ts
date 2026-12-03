import { eccentricitySquared, gridEdges, size, tileCenter } from './terrain.ts'
import type { Bounds } from './terrain.ts'

const intervals = size - 1
const quantization = 32767
const radians = Math.PI / 180
const radii = [6378137, 6378137, 6356752.314245179]

function onQuantizedGrid(value: number) {
  return Math.round(value * quantization) / quantization
}

const uCoordinates = Float64Array.from({ length: size }, (_, col) => col / intervals)
const vCoordinates = Float64Array.from({ length: size }, (_, row) => 1 - row / intervals)
const quantizedU = uCoordinates.map(onQuantizedGrid)
const quantizedV = vCoordinates.map(onQuantizedGrid)

export function terrainMetadata(bounds: Bounds, heights: Float32Array, quantized = false) {
  const [west, south, east, north] = bounds.map(value => value * radians)
  let minimum = Infinity
  let maximum = -Infinity
  for (const height of heights) {
    minimum = Math.min(minimum, height)
    maximum = Math.max(maximum, height)
  }
  const heightRange = maximum - minimum
  const quantizeHeight = quantized && heightRange !== 0
  const center = tileCenter(bounds)
  const [cx, cy, cz] = center
  // 瓦片含负高程时缩小用于地平线剔除的椭球，使最低点也能参与计算。
  const cullingRadii = radii.map(radius => radius + Math.min(0, minimum))
  const [rx, ry, rz] = cullingRadii
  const scaledCenter = [cx / rx, cy / ry, cz / rz]
  const norm = Math.hypot(...scaledCenter)
  const direction = scaledCenter.map(value => value / norm)
  const [dx, dy, dz] = direction

  const u = quantized ? quantizedU : uCoordinates
  const v = quantized ? quantizedV : vCoordinates
  const cosLon = new Float64Array(size)
  const sinLon = new Float64Array(size)
  for (let col = 0; col < size; col++) {
    const lon = west + (east - west) * u[col]
    cosLon[col] = Math.cos(lon)
    sinLon[col] = Math.sin(lon)
  }

  let radiusSquared = 0
  let horizonMagnitude = 0
  let canCull = true
  for (let row = 0, i = 0; i < heights.length; row++) {
    const lat = south + (north - south) * v[row]
    const sinLat = Math.sin(lat)
    const cosLat = Math.cos(lat)
    const primeVertical = radii[0] / Math.sqrt(1 - eccentricitySquared * sinLat ** 2)
    const polarRadius = primeVertical * (1 - eccentricitySquared)
    for (let col = 0; col < size && i < heights.length; col++, i++) {
      let height = heights[i]
      if (quantizeHeight) height = minimum + heightRange * onQuantizedGrid((height - minimum) / heightRange)
      const radial = (primeVertical + height) * cosLat
      const x = radial * cosLon[col]
      const y = radial * sinLon[col]
      const z = (polarRadius + height) * sinLat
      radiusSquared = Math.max(radiusSquared, (x - cx) ** 2 + (y - cy) ** 2 + (z - cz) ** 2)
      if (!canCull) continue

      const sx = x / rx
      const sy = y / ry
      const sz = z / rz
      const magnitudeSquared = Math.max(1, sx * sx + sy * sy + sz * sz)
      const magnitude = Math.sqrt(magnitudeSquared)
      const cosAlpha = Math.min(1, (sx * dx + sy * dy + sz * dz) / magnitude)
      const denominator = (cosAlpha - Math.sqrt(Math.max(0, 1 - cosAlpha ** 2)) * Math.sqrt(magnitudeSquared - 1)) / magnitude
      if (denominator <= 1e-12) canCull = false
      else horizonMagnitude = Math.max(horizonMagnitude, 1 / denominator)
    }
  }
  return {
    minimum,
    maximum,
    center,
    // Allow for rounding to Float32 in local GLB positions.
    sphere: [...center, Math.sqrt(radiusSquared) + 1],
    // Hemisphere roots touch the 90° limit of the scaled-space culling formula.
    // Use a finite point far along the same ray to represent that limit.
    horizon: direction.map(value => value * (canCull ? horizonMagnitude : 1e15)),
  }
}

// High-water-mark indices require vertices to appear in their first-use order.
const vertexOrder: number[] = []
const meshIndices: number[] = []
{
  const remap = new Map<number, number>()
  function add(sample: number) {
    if (!remap.has(sample)) {
      remap.set(sample, vertexOrder.length)
      vertexOrder.push(sample)
    }
    meshIndices.push(remap.get(sample)!)
  }
  for (let row = 0; row < intervals; row++) {
    for (let col = 0; col < intervals; col++) {
      const a = row * size + col
      for (const sample of [a, a + size, a + 1, a + 1, a + size, a + size + 1]) add(sample)
    }
  }
}
const remappedVertices = new Uint16Array(vertexOrder.length)
vertexOrder.forEach((sample, vertex) => { remappedVertices[sample] = vertex })
const meshTopology = Buffer.alloc(4 + meshIndices.length * 2 + gridEdges.length * (4 + size * 2))
{
  let offset = meshTopology.writeUInt32LE(meshIndices.length / 3)
  let highest = 0
  for (const index of meshIndices) {
    const code = highest - index
    offset = meshTopology.writeUInt16LE(code, offset)
    if (code === 0) highest++
  }
  for (const edge of gridEdges) {
    offset = meshTopology.writeUInt32LE(edge.length, offset)
    for (const sample of edge) offset = meshTopology.writeUInt16LE(remappedVertices[sample], offset)
  }
}

// U、V、高程各自连续存放。每列先取差分，再用 ZigZag 编码有符号差值。
const meshUV = Buffer.alloc(vertexOrder.length * 4)
{
  let offset = 0
  let previous = 0
  for (const sample of vertexOrder) {
    const value = Math.round(uCoordinates[sample % size] * quantization)
    const delta = value - previous
    offset = meshUV.writeUInt16LE((delta << 1) ^ (delta >> 31), offset)
    previous = value
  }
  previous = 0
  for (const sample of vertexOrder) {
    const value = Math.round(vCoordinates[Math.floor(sample / size)] * quantization)
    const delta = value - previous
    offset = meshUV.writeUInt16LE((delta << 1) ^ (delta >> 31), offset)
    previous = value
  }
}

export function quantizedMesh(bounds: Bounds, heights: Float32Array) {
  const { minimum, maximum, center, sphere, horizon } = terrainMetadata(bounds, heights, true)
  const headerLength = 92
  const mesh = Buffer.alloc(headerLength + vertexOrder.length * 6 + meshTopology.length)
  let offset = 0
  for (const value of center) offset = mesh.writeDoubleLE(value, offset)
  offset = mesh.writeFloatLE(minimum, offset)
  offset = mesh.writeFloatLE(maximum, offset)
  for (const value of [...sphere, ...horizon]) offset = mesh.writeDoubleLE(value, offset)
  offset = mesh.writeUInt32LE(vertexOrder.length, offset)
  offset += meshUV.copy(mesh, offset)
  if (maximum === minimum) {
    offset += vertexOrder.length * 2
  } else {
    const heightRange = maximum - minimum
    let previous = 0
    for (const sample of vertexOrder) {
      const value = Math.round((heights[sample] - minimum) / heightRange * quantization)
      const delta = value - previous
      offset = mesh.writeUInt16LE((delta << 1) ^ (delta >> 31), offset)
      previous = value
    }
  }
  meshTopology.copy(mesh, offset)
  return mesh
}

const properties = {
  minimum: { type: 'SCALAR', componentType: 'FLOAT32', semantic: 'TILE_MINIMUM_HEIGHT' },
  maximum: { type: 'SCALAR', componentType: 'FLOAT32', semantic: 'TILE_MAXIMUM_HEIGHT' },
  // Cesium unpacks the sphere from an array and reads the horizon point as a Cartesian3.
  sphere: { type: 'SCALAR', componentType: 'FLOAT64', array: true, count: 4, semantic: 'TILE_BOUNDING_SPHERE' },
  horizon: { type: 'VEC3', componentType: 'FLOAT64', semantic: 'TILE_HORIZON_OCCLUSION_POINT' },
}

export const terrainSchema = { classes: { terrain: { properties } } }

export function terrainSubtree(bounds: Bounds, heights: Float32Array, hasChildren: boolean) {
  const { minimum, maximum, sphere, horizon } = terrainMetadata(bounds, heights)
  const binary = Buffer.alloc(64)
  binary.writeFloatLE(minimum, 0)
  binary.writeFloatLE(maximum, 4)
  const spatialValues = [...sphere, ...horizon]
  spatialValues.forEach((value, index) => binary.writeDoubleLE(value, 8 + index * 8))
  const json = Buffer.from(JSON.stringify({
    tileAvailability: { constant: 1, availableCount: 1 },
    contentAvailability: [{ constant: 1 }],
    childSubtreeAvailability: { constant: hasChildren ? 1 : 0 },
    buffers: [{ byteLength: binary.length }],
    bufferViews: [[0, 4], [4, 4], [8, 32], [40, 24]].map(([byteOffset, byteLength]) => ({
      buffer: 0, byteOffset, byteLength,
    })),
    tileMetadata: 0,
    propertyTables: [{
      class: 'terrain',
      count: 1,
      properties: Object.fromEntries(Object.keys(properties).map((name, values) => [name, { values }])),
    }],
  }))
  // Subtree 的 JSON 块用空格补齐到 8 字节边界，后面紧跟二进制元数据。
  const paddedLength = Math.ceil(json.length / 8) * 8
  const header = Buffer.alloc(24 + paddedLength, 32)
  header.write('subt')
  header.writeUInt32LE(1, 4)
  header.writeBigUInt64LE(BigInt(paddedLength), 8)
  header.writeBigUInt64LE(BigInt(binary.length), 16)
  json.copy(header, 24)
  return Buffer.concat([header, binary])
}

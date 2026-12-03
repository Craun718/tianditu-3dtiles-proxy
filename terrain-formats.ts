import { ecef, gridEdges, size, tileCenter } from './terrain.ts'
import type { Bounds } from './terrain.ts'

const intervals = size - 1
const quantization = 32767
const radians = Math.PI / 180
const radii = [6378137, 6378137, 6356752.314245179]

function onQuantizedGrid(value: number) {
  return Math.round(value * quantization) / quantization
}

export function terrainMetadata(bounds: Bounds, heights: Float32Array, quantized = false) {
  const [west, south, east, north] = bounds.map(value => value * radians)
  const minimum = Math.min(...heights)
  const maximum = Math.max(...heights)
  const center = tileCenter(bounds)
  const cullingRadii = radii.map(radius => radius + Math.min(0, minimum))
  const scaledCenter = center.map((value, axis) => value / cullingRadii[axis])
  const norm = Math.hypot(...scaledCenter)
  const direction = scaledCenter.map(value => value / norm)
  let radius = 0
  let horizonMagnitude = 0
  let canCull = true
  for (let i = 0; i < heights.length; i++) {
    const u = (i % size) / intervals
    const v = 1 - Math.floor(i / size) / intervals
    const point = ecef(
      west + (east - west) * (quantized ? onQuantizedGrid(u) : u),
      south + (north - south) * (quantized ? onQuantizedGrid(v) : v),
      quantized && maximum !== minimum
        ? minimum + (maximum - minimum) * onQuantizedGrid((heights[i] - minimum) / (maximum - minimum))
        : heights[i],
    )
    radius = Math.max(radius, Math.hypot(...point.map((value, axis) => value - center[axis])))
    if (!canCull) continue
    const scaled = point.map((value, axis) => value / cullingRadii[axis])
    const magnitude = Math.max(1, Math.hypot(...scaled))
    const cosAlpha = Math.min(1, scaled.reduce((dot, value, axis) => dot + value * direction[axis], 0) / magnitude)
    const denominator = (cosAlpha - Math.sqrt(Math.max(0, 1 - cosAlpha ** 2)) * Math.sqrt(magnitude ** 2 - 1)) / magnitude
    if (denominator <= 1e-12) canCull = false
    else horizonMagnitude = Math.max(horizonMagnitude, 1 / denominator)
  }
  return {
    minimum,
    maximum,
    center,
    // Allow for rounding to Float32 in local GLB positions.
    sphere: [...center, radius + 1],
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

export function quantizedMesh(bounds: Bounds, heights: Float32Array) {
  const { minimum, maximum, center, sphere, horizon } = terrainMetadata(bounds, heights, true)
  const vertices = Buffer.alloc(92 + vertexOrder.length * 6)
  let offset = 0
  for (const value of center) offset = vertices.writeDoubleLE(value, offset)
  offset = vertices.writeFloatLE(minimum, offset)
  offset = vertices.writeFloatLE(maximum, offset)
  for (const value of [...sphere, ...horizon]) offset = vertices.writeDoubleLE(value, offset)
  offset = vertices.writeUInt32LE(vertexOrder.length, offset)
  const components = [
    (sample: number) => (sample % size) / intervals,
    (sample: number) => 1 - Math.floor(sample / size) / intervals,
    (sample: number) => maximum === minimum ? 0 : (heights[sample] - minimum) / (maximum - minimum),
  ]
  for (const component of components) {
    let previous = 0
    for (const sample of vertexOrder) {
      const value = Math.round(component(sample) * quantization)
      const delta = value - previous
      offset = vertices.writeUInt16LE((delta << 1) ^ (delta >> 31), offset)
      previous = value
    }
  }
  return Buffer.concat([vertices, meshTopology])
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
  const paddedLength = Math.ceil(json.length / 8) * 8
  const header = Buffer.alloc(24 + paddedLength, 32)
  header.write('subt')
  header.writeUInt32LE(1, 4)
  header.writeBigUInt64LE(BigInt(paddedLength), 8)
  header.writeBigUInt64LE(BigInt(binary.length), 16)
  json.copy(header, 24)
  return Buffer.concat([header, binary])
}

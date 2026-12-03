import { serve } from '@hono/node-server'
import { createTerrainApp } from './app.ts'

const app = createTerrainApp({
  token: process.env.TIANDITU_TOKEN,
  terrainMaxLevel: Number(process.env.TERRAIN_MAX_LEVEL ?? 14),
})

serve({
  fetch: app.fetch,
  hostname: process.env.HOST ?? '127.0.0.1',
  port: Number(process.env.PORT ?? 3000),
}, ({ address, port }) => console.log(`Terrain service listening on ${address}:${port}`))

# 天地图地形转 3D Tiles

Hono 服务按请求读取天地图 `elv_c` 高程瓦片，提供独立的 3D Tiles 网格图层、Quantized Mesh 地形和实验性 GLB 地形。天地图 Key 由服务端传给上游。

## 运行

需要 Node.js 22.18 或更新版本以及 pnpm。

```bash
pnpm install --frozen-lockfile
cp .env.example .env
# 在 .env 中填写 TIANDITU_TOKEN
pnpm start
```

## Nginx 缓存与压缩

将仓库中的 `nginx.conf` 纳入 Nginx 的 `http` 块，例如放入已被加载的 `conf.d` 目录。示例监听 8080，连接同一主机的 Node 默认端口 3000。部署时可调整监听地址、上游地址和缓存路径，并确保 Nginx 能写入缓存目录。用 `nginx -t` 检查配置后重载。

Nginx 按 URL 缓存成功的 tileset JSON 和 GLB，缓存有效期为 5 分钟。同一 URL 的并发冷请求通过缓存锁合并回源。客户端支持 gzip 时使用 level 1，响应包含 `Vary: Accept-Encoding`。Node 会合并同一源瓦片的并发读取，并在解码成功后将高程网格缓存 30 秒。缓存按最近最少使用顺序淘汰，高程数据预算为 32 MiB。

在 CesiumJS 已有的 Viewer 中加载（直连 Node 时使用端口 3000）。

```js
const tileset = await Cesium.Cesium3DTileset.fromUrl(
  'http://127.0.0.1:8080/tileset.json',
);
viewer.scene.primitives.add(tileset);
// 使用现有 Viewer 的相机定位到你要查看的区域。
```

## 覆盖范围

入口从东西半球两个根瓦片开始，Cesium 通过外部 tileset 按需加载可见区域。瓦片坐标采用地理四叉树，Y 从北往南，上游参数 `l` 等于本服务层级加一。第 0～4 级使用零高程网格，和旧版 Provider 的粗层行为一致。更细的层级由天地图返回的数据和 Key 权限决定。上游返回 404、204 或空响应体时，该分支的细瓦片返回 404。

输出为独立网格图层。GLB 使用纯色材质，沿边缘增加裙边，保留源高程数值并按 WGS84 椭球高定位。

已有 Hono 项目可以通过 `app.route('/terrain', createTerrainApp({ token }))` 挂载，入口随之变为 `/terrain/tileset.json`。

`pnpm test` 使用模拟上游运行，无需 Key。`pnpm typecheck` 运行 TypeScript 类型检查。

## 在 CesiumJS 1.145 中加载地形

以下示例使用已有的 `viewer` 和它当前的影像图层。选择一种地形接口，影像会随 Globe 的地形网格贴地。通过 Nginx 访问时使用端口 8080，直连 Node 时改用 3000。

Quantized Mesh 使用 WGS84 地理四叉树和 TMS 行号，暂不提供水面掩膜和法线。

```js
viewer.terrainProvider = await Cesium.CesiumTerrainProvider.fromUrl(
  'http://127.0.0.1:8080/terrain/quantized-mesh/',
);
viewer.camera.setView({
  destination: Cesium.Cartesian3.fromDegrees(110.3, 25.3, 15000),
});
```

GLB 地形使用 CesiumJS 1.145 的实验性 Provider。每个隐式 subtree 包含一级，客户端根据 GLB 中的四边索引生成裙边。

```js
viewer.terrainProvider = await Cesium.Cesium3DTilesTerrainProvider.fromUrl(
  'http://127.0.0.1:8080/terrain/3dtiles/tileset.json',
);
viewer.camera.setView({
  destination: Cesium.Cartesian3.fromDegrees(110.3, 25.3, 15000),
});
```

两种地形接口默认提供 0～14 级。可在 `.env` 中设置 `TERRAIN_MAX_LEVEL`，范围为 4～22 的整数。0～4 级使用零高程网格。细层遇到上游 404、204 或空响应时，服务返回 404，由客户端处理缺失瓦片。缺 Key、上游拒绝、超时和解码失败仍按原有错误状态返回。

Nginx 对两种地形接口的清单、subtree 及二进制瓦片使用同样的 5 分钟成功响应缓存和并发回源锁。独立网格、Quantized Mesh 和 GLB 地形在坐标统一换算后共享同一份高程网格，串行请求也可以命中 Node 缓存。

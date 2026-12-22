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

高程瓦片默认按全球瓦片坐标分配到 `t0`–`t7`。设置 `TILE_LOAD_BALANCE=0` 后，使用 `TIANDITU_UPSTREAM_HOST` 指定的天地图分片域名，默认 `t0.tianditu.gov.cn`。

## Nginx 缓存与压缩

将仓库中的 `nginx.conf` 纳入 Nginx 的 `http` 块，例如放入已被加载的 `conf.d` 目录。示例监听 8080，连接同一主机的 Node 默认端口 3000。部署时可调整监听地址、上游地址和缓存路径，并确保 Nginx 能写入缓存目录。用 `nginx -t` 检查配置后重载。

- **Nginx 响应缓存**按 URL 缓存三种入口的成功响应，保留 5 分钟。同一 URL 的并发冷请求通过缓存锁合并。客户端支持 gzip 时使用 level 1，响应包含 `Vary: Accept-Encoding`。
- **Node 高程缓存**按统一换算后的全球瓦片坐标索引。独立图层 JSON 和 GLB、`.subtree`、地形 GLB 和 Quantized Mesh 共享下载和解压结果，串行请求也可命中。成功解码的网格保留 30 秒，高程数据预算为 128 MiB，按最近最少使用顺序淘汰。粗层使用共享零高程网格。缺瓦片、超时和解码失败等结果均可在后续请求中重新回源。

## 在 CesiumJS 中加载独立网格图层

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

## 本地真实场景验证

细层使用天地图实际返回的平原、山地和海岸高程。粗层和半球根瓦片使用内置的零高程网格，并另用负高程网格覆盖边界情况。优化前后的样本 GLB 字节一致，Quantized Mesh 顶点编码、三角形和边缘索引一致。Cesium 对样本包围球和地平线点的剔除结果一致。

| 编码 | 优化前 P95 | 优化后 P95 |
| --- | ---: | ---: |
| `.subtree` | 6.81 ms | 0.53 ms |
| Quantized Mesh | 6.93 ms | 1.00 ms |

### Cesium 回放

无头 CesiumJS 1.145 直连 Node，使用 GLB 地形 Provider 回放同一条云南相机轨迹，测试最高层级为 6。热缓存使用新浏览器上下文复用 Node 缓存，并发冷启动由两个客户端同时开始。每种场景对优化前后各回放一次。请求延迟包含当次上游网络波动，下行响应体按未压缩字节计。

| 场景 | 回源次数 | 浏览器地形请求 P95 | Node 事件循环延迟 P95 | Node 峰值 RSS | 下行响应体 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 冷缓存 | 6 → 6 | 681.2 → 656.0 ms | 12.78 → 10.60 ms | 151.1 → 183.7 MiB | 14,567,339 B |
| 热缓存 | 6 → 0 | 341.8 → 16.7 ms | 11.94 → 10.63 ms | 192.1 → 189.7 MiB | 14,567,339 B |
| 并发冷启动 | 6 → 6 | 216.7 → 504.6 ms | 13.12 → 10.78 ms | 213.1 → 192.7 MiB | 29,134,678 B |

### Nginx gzip 对比

使用本地 Nginx 1.28.0 和仓库的代理缓存配置。四个坐标各请求独立网格 GLB 和地形 GLB，先预热 Nginx 缓存，再用 8 路并发循环请求。每个压缩级别测三轮，每轮 384 次请求。表中合计每个坐标的两种 GLB 压缩响应体。

| 样本（全球 `z/x/y`） | 高程范围 | level 1 | level 4 |
| --- | ---: | ---: | ---: |
| 粗层 `4/24/5` | 0 m | 974,599 B | 776,209 B |
| 平原 `10/1685/296` | 9～24 m | 1,004,024 B | 819,590 B |
| 山地 `10/1600/350` | 1,866～4,624 m | 1,128,434 B | 919,125 B |
| 海岸 `10/1714/341` | 0～559 m | 1,058,075 B | 867,436 B |
| 合计 | | 4,165,132 B | 3,382,360 B |

level 4 的响应体缩小 18.8%，但每轮 Nginx CPU 时间的中位数从 1.12 s 增至 2.14 s（+91.1%），各轮请求 P95 的中位数从 26.6 ms 增至 48.6 ms（+82.7%）。因此 `nginx.conf` 保持 gzip level 1。这些结果来自本地环境，部署环境尚未复测。

## 许可证

本项目源代码采用 [Apache License 2.0](LICENSE)。使用天地图服务和高程数据时，适用天地图的授权条款。

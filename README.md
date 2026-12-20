# A股预期差研判看板 · EXPECTATION RADAR

完全沿用 `a-share-hot-ranks` 工程体系：**零构建原生 HTML / CSS / JS 前端 + 纯 Python 3 标准库采集引擎 + GitHub Actions 定时更新 + GitHub Pages 免费托管**。

均衡融合**波段基本面预期**与**短线信息面催化**，纯规则量化建模（无 AI 黑盒），核心识别「预期变动 vs 市场定价」之间的**预期差**。

## 核心功能

- **10 大免费公开数据源融合（纯 Python 标准库直采）**：
  - **基本面预期引擎**：业绩预告、业绩快报、券商个股研报（首次覆盖 / 评级上调 / EPS 盈利预测）、行业研报、估值安全垫（PE-TTM / 前瞻 PE / PB / 市值）。
  - **信息面催化引擎**：重大公告规则分级（S级并购重组/大额订单/业绩预喜，A级新药突破/回购增持/股权激励）、机构调研密度聚合、股东增减持、7×24 重磅电报、财联社未来事件潜伏日历、未来 30 日限售股解禁排雷。
- **六大实战视图**：
  1. **预期差雷达（主视图）**：原生 SVG 交互式四象限分布图（20日涨跌 × 综合预期分）+ 全列可排序预期总榜，点击任意行展开完整「基本面 + 信息面 + 排雷」证据链；自动同源联动人气榜点亮 **`🔥人气#N`** 共振徽章。
  2. **基本面预期**：业绩预告/快报、券商个股研报与 EPS 盈利预测、行业研报精选。
  3. **信息面催化**：S/A/B 级重大公告、机构调研潜伏榜、7×24 加红电报、解禁与减持排雷池。
  4. **事件潜伏日历**：未来产业大会与宏观政策时间轴（带 `T-N` 倒计时）+ 大额解禁节点 + 支持手动添加自定义潜伏事件。
  5. **行业预期热力**：自上而下按行业聚合预期热度与低位补涨机会，点击行业一键过滤标的。
  6. **预期跟踪本 & 模型说明**：记录个人看好的「预期假设 / 催化日 / 证伪条件」，自动拉取实时价算收益率，支持 JSON 备份导入导出。
- **混合实时机制**：定时快照提供深度基本面与信息面沉淀，盘中支持一键/自动 JSONP 直连东财刷新实时行情与 20 日定价位置。

## 文件结构

```text
a-share-expectation/
├── index.html                      # 原生 HTML5 单页入口
├── styles.css                      # 深浅双主题现代金融终端样式
├── app.js                          # 零依赖前端逻辑（6视图 + SVG四象限 + 跟踪本 + JSONP实时行情）
├── fetch_expectation.py            # 纯 Python 3 标准库多源采集与预期差量化引擎
├── data.json                       # 采集生成的全量预期快照
├── data-fallback.js                # 本地直接双击 index.html 时的兜底数据
├── .nojekyll                       # GitHub Pages 静态标记
└── .github/workflows/deploy.yml    # GitHub Actions 定时采集与 Pages 自动发布
```

## 本地运行与调试

1. 抓取最新预期数据（仅需 Python 3，无需安装任何第三方库）：

```bash
python3 fetch_expectation.py
```

2. 在上级工作区目录启动静态服务（可同时体验 `a-share-hub` 门户与跨看板人气榜联动）：

```bash
cd /Users/shadow/Documents/antigravity
python3 -m http.server 8080
```

浏览器访问：`http://127.0.0.1:8080/a-share-hub/` 或 `http://127.0.0.1:8080/a-share-expectation/`。

## 部署到 GitHub Pages（3 步上线）

1. 在 GitHub 新建公开仓库 `a-share-expectation`，将本目录推送至 `main` 分支：

```bash
cd a-share-expectation
git init -b main
git add .
git commit -m "feat: A股预期差研判看板（基本面×信息面双引擎）"
git remote add origin git@github.com:shaDowPark/a-share-expectation.git
git push -u origin main
```

2. 打开仓库 `Settings → Pages` → `Build and deployment` → `Source` 选择 **`GitHub Actions`**。
3. 在 `Actions` 页面即可看到 **`更新预期差看板并部署 GitHub Pages`** 自动运行，完成后通过 `https://shadowpark.github.io/a-share-expectation/` 访问，并自动与 `a-share-hub` 门户联通。

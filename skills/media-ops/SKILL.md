# 影视自动化：百度网盘 → NAS → 绿联影视

这套流程用于"用户说想看某部剧 → 自动补齐缺的集数 → 整理进媒体库"。

## 架构

```
pansou(搜索) → 百度网盘(转存到 /绿联下载) → 网盘工具(实时同步)
   → NAS /volume1/Downloads/BaiduNetDisk → 复制+改名 → /volume1/影视/动漫/<剧名> (年份)/
```

| 环节 | 由谁负责 |
|---|---|
| 搜索资源 | `pansou_search`（插件工具） |
| 解析分享、判重 | `baidu_share_info` + `baidu_list`（插件工具） |
| 转存 | `baidu_transfer`（插件工具，需在设置里开「允许转存」） |
| 网盘→NAS | 绿联「网盘工具」的同步任务（用户配置，实时同步） |
| 归位改名 | 本 skill 的脚本（NAS 文件 API） |
| 刮削 | 绿联影视（用户已开启「优先本地信息」） |

## 关键路径

| 用途 | 路径 |
|---|---|
| 网盘暂存 | `/绿联下载/<剧名>/` |
| NAS 暂存 | `/volume1/Downloads/BaiduNetDisk/<剧名>/` |
| 媒体库 | `/volume1/影视/动漫/<剧名> (年份)/` |
| 电影库 | `/volume1/影视/电影/<片名> (年份)/` |

## 标准补集流程

1. **先用 TMDB 定基准**：`node scripts/tmdb_season.mjs <tmdbId> <season>` 拿到"已播出集数"
   （不要用"源里有多少集"当基准——源本身可能缺集）
1b. **再算缺口**：TMDB 已播出 − 本地已有 = 真正要补的集
1c. **多源评分选源**：`baidu_rank_sources(keyword, needEpisodes="1-29,52")`
   —— 不要直接取第一条。评分含覆盖度、每集体积（码率代理）、4K/HDR 比例；
   **标题写"4K HQ"不代表高码率**，实测有源标称 4K 但每集只有 1GB
2. `baidu_share_info(shareUrl, pwd, subdir?)` — 返回 files[]（name/size/fsId）；
   若源是"整季打包"，先不传 subdir 看返回的 `subdirs`，再带上子目录名重查
3. `baidu_list("/绿联下载/<剧名>")` 和 NAS `ls` 媒体库 — 确认已有哪些集
4. `baidu_transfer(shareUrl, pwd, episodes="150,152-167", subdir="<剧名>", shareSubdir="<源内子目录>")`
   - 只传缺的 fs_id，内部还会检查目标目录已存在的集
5. 等同步完成——**不要靠人盯**：把 `wait_sync.mjs` 挂成后台任务（`run_in_background`），
   它每 60 秒轮询一次，全部就绪后退出并触发 DSH 的完成通知，届时再归位。
6. 跑 `copy_in.mjs` 复制并改名进媒体库

## 清理策略（下载 → 媒体库之后）

每集可能同时存在于三处：网盘暂存、NAS 下载区、媒体库。**空间策略不同**：

| 位置 | 策略 | 原因 |
|---|---|---|
| NAS `/Downloads/BaiduNetDisk` | ✅ 验证后删（进回收站） | NAS 空间有限，纯中转 |
| 网盘 `/绿联下载` | ⚠️ **保留**，定期手动清 | 网盘空间充裕，相当于异地备份 |
| 媒体库 | 不动 | — |

**删除必须过校验闸门**（脚本已实现）：

```bash
node cleanup_staging.mjs --src "<下载目录>" --dst "<媒体目录>"            # dry-run
node cleanup_staging.mjs --src "<下载目录>" --dst "<媒体目录>" --confirm   # 真删
```

闸门规则：媒体库必须有**同集且字节数完全一致**的文件，否则保留。
实测拦下过一次：暂存区是 2.34G 的高码率版，媒体库里是 0.62G 低码率版——大小不一致，脚本拒绝删除。

> 网盘侧没有删除工具，这是插件的安全设计（白名单里没有 delete）。清理网盘只能手动。

## 一条龙用法

常规补集不用分四步，直接：

```bash
node pipeline.mjs --show 沧元图 --year 2023 --season 1 --episodes 104-110 \
  --share "https://pan.baidu.com/s/1xxx" --pwd 8888 --clean
```

它会依次执行：转存 → `wait_sync` 等同步 → `copy_in` 归位 → `cleanup_staging --confirm` 清暂存，
任一步失败即中止。加 `--dry-run` 先看计划；`--skip-transfer` 表示已经转存过、只跑后三步。

**媒体目录布局自动判断**：`--season 1` 视为单季，平铺到 `<剧名> (年份)/`；
`--season 2` 及以上视为多季，落到 `<剧名> (年份)/Season NN/`。
判断错了用 `--flat` / `--season-dir` 显式覆盖。跑之前先看 `--dry-run` 打印的「媒体目录」那一行。

**电影走另一条通路**：`pipeline.mjs` 是按集号筛选的，电影文件名让 `episodeOf()` 返回 `null`，
连 `transferEpisodes()` 都进不去。电影用 `movie.mjs`：

```bash
node movie.mjs --title 欢迎来龙餐馆 --year 2026 --tmdb 1391021 \
  --share "https://pan.baidu.com/s/1xxx" --pwd 8888 --pick largest --clean
```

默认挑**体积最大**的视频文件（标题里的「4K HQ」不可信，实测有源标 4K 但只有 15G/片），
默认**移动**（电影 20–30G，复制要占两倍空间），跨共享目录被拒时自动退化为复制。
`--expect-size` 用于 `--skip-transfer` 续跑时校验同步到的字节数。

## 命名规范（已固化）

```
<剧名> (<首播年份>)/
    <剧名> S<SS>E<EEE>[ [2160p|1080p]].<ext>
```
- 多季剧加 `Season NN/` 子目录
- 单季剧不加 Season 目录
- 剧名用中文，画质标签用方括号
- 每部剧根目录放 `tvshow.nfo`（`<uniqueid type="tmdb">`）钉住 TMDB 条目

## 已知坑（都是实测踩过的）

1. **`CpMovePath` 的 `type` 决定复制还是移动** —— `type=false` 是**复制**（源保留），
   `type=true` 是**移动**（源删除）；响应 `receipt.type` 会如实给出 `OPERATION_TYPE_COPY` / `OPERATION_TYPE_MOVE`。
   早期 `copy_in.mjs` 把 `type:true` 当复制用，实际一直在**移动**，导致暂存区被悄悄清空、
   `cleanup_staging` 永远看到「0 个文件」。现已统一走 `lib/nas.js` 的 `copy()` / `move()`。
   → 对策：能"原地改名"就原地改名；目录合并用**目录级 rename**。
2. **NAS 文件写入只能覆盖，不能新建** —— `WriteFile` 对不存在的文件报 `1302 Path does not exist`。
   → 对策：用 `CreateFile`（可带 content，见 `scripts/create_file.mjs`）。
   → **反向的坑**：`CreateFile` 对**已存在**的文件返回成功但**什么都不做**（静默 no-op）。
     早期 `write_nfos.mjs` 因此报告「✅ 成功」却从未更新过任何 NFO。
     `lib/nas.js` 的 `createFile()` 已改为「存在则 WriteFile 覆盖，不存在则 CreateFile」，
     并区分返回 `{ created }` / `{ overwritten }`。
3. **百度分享页 `surl` 不带前导 `1`** —— 链接是 `/s/1abc`，API 参数要 `abc`。
4. **`randsk` 是 URL 编码的** —— 必须先 `decodeURIComponent`，否则二次编码导致 `errno -9`。
5. **分享 `dir` 的完整格式**：`/sharelink0-<分享根fsid>/<分享根目录名>[/<子目录>]`
   - 前缀 `sharelink0-` 实测通用（`sharelink<uk>-` 也行，但 uk 段来源不稳定）
   - 分享根路径直接写在分享页的 `"path"` 字段里，解析它最稳
   - **整季打包的源**（如 `神墓 (2022)/第 3 季 - .../`）必须再拼一层子目录；
     `baidu_share_info` 会返回 `subdirs` 列表，把它填进 `shareSubdir` 即可
6. **`/share/list` 必须带真实 `bdstoken`**（`/api/gettemplatevariable` 获取），传 `"null"` 不行。
7. **百度官方「分享转存」是付费企业接口** —— 个人只能走网页端 `/share/transfer`（cookie 鉴权）。
8. **同名剧容易撞名** —— 《斗破苍穹》有真人版/动态漫画/Q版等多个 TMDB 条目，必须靠 `tvshow.nfo` 钉 id。
9. **绿联影视需开「优先本地信息」**，NFO 才生效；多季剧（如斗破苍穹）只靠 tvshow.nfo 可能仍拆分成两个合集。
10. **删除操作必须显式确认** —— 曾经因为一个把路径写死的 `delete.mjs`，误删了整部剧（37 集）。
    → 铁律：**不要保留写死路径的删除脚本**；任何删除前必须打印目标路径并要求 `--confirm`；
      回收站若无权访问（`#recycle` 会报 Insufficient permissions），只能由用户在 NAS 界面恢复。
    → `normalize.mjs` 已按此改造：`--apply` 只改名，删重复必须再加 `--confirm`；
      集号解析不出或像年份（19xx/20xx）的文件一律跳过，体积相同也不删。
11. **文件被占用时 `CpMovePath` 会失败**（`Insufficient permissions` / `context deadline exceeded`），
    但 `Rename` 仍然可用——先改名保证刮削正确，目录合并等锁释放后再做。
12. **`/app` 不是持久卷** —— 放在 `/app` 的东西容器重建可能丢；持久位置是 `/root/.dsh`。
13. **`Rename` 的响应是 `RenameResponse`，不是 `FileStatus`** —— 类型写错时 protobuf **不报错**，
    静默解出 `{}`，于是「改名失败」被当成成功打印 ✅。必须解 `RenameResponse` 并校验
    `receipt.status === 'RECEIPT_STATUS_DONE'`。`lib/nas.js` 的 `receiptOk()` 已统一处理。
14. **目标目录不存在时，`CpMovePath` 报的是 `Insufficient permissions`**，不是 `Path does not exist`。
    极易误判成权限问题。→ 复制前必须先 `ensureDir`（`CreateDir` 带 `make_all` 可建多级）。
15. **`CreateDir` 对已存在目录报 1327 `A folder with the same name exists`** ——
    `lib/nas.js` 的 `ensureDir()` 把它当成功（幂等），可以放心重复调用。
16. **`--dst` 传剧集根目录时，Season 子目录里的集会被漏判** —— 早期 `copy_in.mjs` 只 `ls` 一层，
    根目录下只有 `Season 04/` 和 `tvshow.nfo`，于是打印「媒体库已有 0 集」，
    差点把已有的 15 集重复入库。现在 `copy_in` / `cleanup_staging` 都会递归一层 Season 子目录，
    且 `--season>1` 时自动定位/创建 `Season NN`。
17. **`CpMovePath` 的 `dst` 必须是目录，不是完整文件路径** —— 传文件路径时 NAS 报的又是
    `Insufficient permissions`（和 #11、#14 同一句话术，三种不同原因共用一个错误，极易误判）。
    正确顺序：`copy / move(src, 目标目录)` → 校验落盘字节数 → 再 `rename` 成规范名。
    `copy_in.mjs` 一直是对的，`movie.mjs` 初版踩了这个坑（连试三次才定位到参数语义）。
18. **跨共享目录不能 rename** —— 从 `Downloads` 往 `影视` 做 `move()` 可能被拒（同样是
    `Insufficient permissions`）。退化成 `copy()`，源文件交给清理步骤按「同字节」校验后删。

## 脚本（在本 skill 的 scripts/ 下）

所有脚本都通过 `lib/nas.js` 的 `createNas()` 拿 NAS 客户端（内部按 `dsh-ugreen-nas`
条目 id 读 endpoint/token，不会串到别的插件），从
`/root/.dsh/profiles/web/node_modules/dsh-ugreen-nas/lib/protobuf.js` 取 protobuf 编解码。
**不要在脚本里另写一份 post/ls/rename 样板**——那正是 `FileStatus` 类型错误和
`.data.data` 多剥一层这两个 bug 的来源。集号解析统一走 `lib/episodes.js`。

`createNas()` 返回：`ls / lsEx / exists / ensureDir / rename / copy / move / del / createFile / readFile`，
全部返回 `{ ok, error?, ... }`，且已内置 60s 超时与 `receipt.status` 校验。

| 脚本 | 用途 |
|---|---|
| `ls.mjs <目录>` | 列出 NAS 目录（含隐藏项，比 `ugreen_file_list` 可靠） |
| `scan.mjs` | 深度扫描媒体库，统计每部剧的集数 |
| `normalize.mjs [--apply] [--confirm] [--show <剧名>]` | 批量归一化命名。默认 dry-run；`--apply` 只改名；再加 `--confirm` 才删重复（进回收站） |
| `copy_in.mjs --src <暂存> --dst <媒体> --show <剧名> --year <年> [--season 1] [--episodes "16,18-20"] [--dry-run] [--move]` | 把下载完成的集复制进媒体库并改名。`--dst` 可传剧集根目录（自动落 Season NN）；默认复制，`--move` 才移动 |
| `write_nfos.mjs [--dry-run] [--force] [--show <剧名>]` | 批量写 `tvshow.nfo`。剧单来自登记表，默认只补缺失/内容不对的，幂等可反复跑；写入后回读校验 |
| `register.mjs --scan [--dry-run] [--prune]` | **扫描媒体库，自动发现新剧并更新登记表**。新增剧不用改代码；`--prune` 清理磁盘上已不存在的幽灵条目 |
| `register.mjs --list` | 打印登记表（含缺 tmdbId 的提醒） |
| `register.mjs --set-tmdb "<剧名>" <id>` | 给某部剧填 TMDB id |
| `register.mjs --remove "<目录名>"` | 从登记表移除（不动磁盘文件） |
| `create_file.mjs <路径> [内容]` | 用 CreateFile 新建文件（可带内容）；缺路径会直接报用法退出 |
| `wait_sync.mjs --dir <目录> (--from <起> --to <止> \| --episodes "201,208-219")` | **轮询等待同步完成**（支持非连续集号；后台跑，完成即触发通知） |
| `cleanup_staging.mjs --src <暂存> --dst <媒体> [--confirm]` | 清理下载区：媒体库有同集同字节才删，默认 dry-run |
| `pipeline.mjs --show … --year … --episodes … --share … [--clean] [--dry-run] [--skip-transfer]` | 一条龙：转存 → 等同步 → 归位 → 清暂存 |
| `movie.mjs --title … --year … [--tmdb …] --share … [--pick largest\|<文件名子串>] [--share-subdir …] [--copy] [--clean] [--dry-run] [--skip-transfer] [--expect-size …]` | **电影一条龙**（`pipeline.mjs` 按集号筛选，电影走这条）：选片 → 转存 → 等同步 → 归位改名 → 写 `movie.nfo`（TMDB 公开页抓标题/年份/上映日/片长/简介）→ 清暂存 |
| `tmdb_season.mjs <tmdbId> <season> [--json]` | 从 TMDB 抓已播出集数，作为补集基准 |

## 媒体库现状：现查，不要缓存

媒体库随时在变（补集、改名、去重），**不要把集数或"待补"状态写进文档**——过期数据比没有更危险。

需要现状时现场跑：

```bash
node scripts/scan.mjs                                     # 每部剧现有多少集
node scripts/ls.mjs "/volume1/影视/动漫/<剧名> (年份)"      # 某部剧的具体集号
```

判缺集时，用"源里的集号集合"减"本地集号集合"，不要依赖任何记忆或文档。

## 改代码后必做

```bash
cd <插件目录>
npm test          # 冒烟测试：集号解析 / share 路径归一化 / skill 注册契约
```

DSH 的加载期错误（例如 skill 的 `rank` 字段缺失）**语法检查发现不了**，只有跑测试或真正加载才会暴露。

## 新会话如何接手

1. 加载本 skill，读一遍"已知坑"
2. `node scripts/scan.mjs` 看媒体库现状（不要凭记忆）
3. 问用户要补哪部 / 整理什么
4. 按"标准补集流程"执行；写操作前先给出计划让用户确认

不要假设上一个会话做到哪一步——一切以磁盘现状为准。

## 剧集登记表（个人数据，不进仓库）

剧单**不再硬编码在脚本里**，由 `register.mjs` 维护。

**存放位置**（这是个人数据，不是代码）：

```
优先级：--registry <路径>  >  $DSH_MEDIA_REGISTRY  >  <profileDir>/media-shows.json
默认：  /root/.dsh/profiles/web/media-shows.json
```

> ⚠️ 早期版本把它放在 `skills/media-ops/shows.json`，会随 npm 包和公开 GitHub 一起分发——
> 别人装了这个包，一开始就带着你的剧单，他自己的剧再追加进来，两份数据混在一起。
> 现已迁出仓库；仓库里只保留 `shows.example.json` 作为格式示例，真实数据被 `.gitignore` 挡住。

设计原则：**能从磁盘推断的，就不写进配置**。

| 字段 | 来源 |
|---|---|
| `dir` / `title` / `year` | 目录名 `<剧名> (<年份>)` 直接解析 |
| `layout` | 看目录里有没有 `Season NN` 子目录 |
| `seasons` | 从 Season 目录名解析 |
| `tmdbId` | 优先沿用已有登记，否则从 `tvshow.nfo` 读回 |

**人工覆盖**：目录结构不规整的剧（如按「篇章」分目录），在登记项里加
`"layoutLocked": true` 并手写 `layout`，`--scan` 就不会再覆盖它。
其余自定义字段（如 `note`）也会原样保留。

**同名剧**：`--show` / `--set-tmdb` 按剧名匹配时，若命中多部（如「诛仙 (2022)」
和「诛仙 (2024)」）会报歧义并列出候选，需改用完整目录名。

**幽灵条目**：剧目录改名或删除后，登记表里的旧条目不会自动消失（默认只增不删，
避免误删人工填的 tmdbId）。`--scan` 会提示「有条目在磁盘上已不存在」，
加 `--prune` 才真正清理。

**NAS 不可达**：`--scan` 若在根目录下一部剧都没扫到，会直接报错退出（而不是
静默报告「无需改动」）——路径写错和 NAS 挂掉都不该被当成「没有新剧」。

**新增一部剧的流程（全程不改代码）：**

```bash
# 1. 把剧集放进 /volume1/影视/动漫/<剧名> (<年份>)/
# 2. 扫描登记（自动发现新目录）
node scripts/register.mjs --scan
# 3. 若提示缺 tmdbId，人工确认后补上（撞名风险，见下方）
node scripts/register.mjs --set-tmdb "剧名" 123456
# 4. 写 NFO
node scripts/write_nfos.mjs
```

只有 `tmdbId` 必须人工确认一次——目录名里没有这个信息，且同名剧容易撞（见下方撞名风险）。

## TMDB 参考 ID（稳定，可直接用）

仙逆 223911 · 沧元图 229192 · 择天记 282158（2026 3D 版，26 集） · 光阴之外 281233 ·
深空彼岸 283119 · 神墓 206343 · 斗破苍穹 79481（年番=第5季，共 219 集） · 星辰变 83708 · 永生 156571 · 诛仙 206484

> 撞名风险：《斗破苍穹》还有真人版(81500)、动态漫画(206080)、Q版(321795)；
> 《择天记》有 2017 真人(71419)、2015 动画(104697)。写 `tvshow.nfo` 时必须核对 ID。

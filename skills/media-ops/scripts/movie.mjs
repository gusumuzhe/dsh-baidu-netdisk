/**
 * 电影一条龙：选文件 → 转存 → 等同步 → 归位改名 → 写 movie.nfo →（可选）清暂存。
 *
 * 剧本走 pipeline.mjs（按集号筛选），电影没有集号，`episodeOf()` 解析不出文件，
 * transferEpisodes 也没法用，所以单独一条通路。
 *
 * 用法（在任意目录执行，脚本内部用绝对路径）：
 *   node scripts/movie.mjs --title 欢迎来龙餐馆 --year 2026 --tmdb 1391021 \
 *     --share <链接> --pwd 8888 [--share-subdir <源内子目录>] \
 *     [--pick largest|<文件名子串>] [--tag 2160p|1080p] [--dir-name <目录名>] \
 *     [--copy] [--clean] [--dry-run] [--skip-transfer] [--interval 60] [--timeout 300]
 *
 * 默认 **移动**（同卷 rename）而不是复制：电影动辄 20–30G，复制会让暂存区
 * 和媒体库各占一份，容易把卷塞满。移动失败时源文件原样留在暂存区，可重试。
 * 想要保留暂存副本，加 --copy。
 */
import { execFileSync } from 'node:child_process'
import { BaiduClient } from '../../../lib/baidu.js'
import { readPluginConfig } from '../../../lib/profile.js'
import { createNas, isDownloading, VIDEO_RE, gb } from '../../../lib/nas.js'

const argv = process.argv.slice(2)
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d }
const flag = (k) => argv.includes(k)

const TITLE = arg('--title')
const YEAR = arg('--year')
const TMDB = arg('--tmdb', '')
const SHARE = arg('--share')
const PWD = arg('--pwd', '')
const SHARE_SUBDIR = arg('--share-subdir', '')
const PICK = arg('--pick', 'largest')
const TAG = arg('--tag', '')
const DIR_NAME = arg('--dir-name', TITLE && YEAR ? `${TITLE} (${YEAR})` : TITLE)
const INBOX = arg('--inbox', '/绿联下载')
const DOWNLOADS_ROOT = arg('--downloads', '/volume1/Downloads/BaiduNetDisk')
const LIBRARY = arg('--library', '/volume1/影视/电影')
const INTERVAL = Math.max(Number(arg('--interval', 60)), 15) * 1000
const TIMEOUT = Math.max(Number(arg('--timeout', 300)), 5) * 60 * 1000
let COPY = flag('--copy')
const CLEAN = flag('--clean')
const DRY = flag('--dry-run')
const SKIP_TRANSFER = flag('--skip-transfer')
const EXPECT_SIZE = Number(arg('--expect-size', '0')) || 0

if (!TITLE || !YEAR) {
  console.error('用法: node movie.mjs --title <片名> --year <年份> [--tmdb <id>] --share <链接> [--pwd <码>] [--pick largest|<子串>] [--share-subdir <目录>] [--tag 2160p] [--copy] [--clean] [--dry-run] [--skip-transfer]')
  process.exit(1)
}
if (!SKIP_TRANSFER && !SHARE) {
  console.error('缺少 --share（或用 --skip-transfer 表示已转存到暂存区）')
  process.exit(1)
}

const STAGING = `${INBOX}/${TITLE}`
const STAGING_NAS = `${DOWNLOADS_ROOT}/${TITLE}`
const MEDIA_DIR = `${LIBRARY}/${DIR_NAME}`

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36'

/** 画质标签：文件名有 2160p/4K 就 2160p，有 1080p 就 1080p，否则空。 */
const qualityTag = (name) => {
  const s = String(name || '').toLowerCase()
  if (/(2160p|4k|uhd)/.test(s)) return '2160p'
  if (/(1080p|fhd)/.test(s)) return '1080p'
  return ''
}

const escapeXml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** 从 TMDB 电影页抽元数据（公开页面，无需 API key）。 */
const fetchMovieMeta = (id) => {
  let html = ''
  try {
    html = execFileSync('curl', [
      '-sSL', '--max-time', '30',
      '-H', 'Accept-Language: zh-CN,zh;q=0.9',
      '-A', UA,
      `https://www.themoviedb.org/movie/${id}?language=zh-CN`,
    ], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
  } catch (e) {
    return { ok: false, error: `TMDB 抓取失败：${e.message}` }
  }
  if (!html || html.length < 2000) return { ok: false, error: 'TMDB 返回内容过短，可能被拦截' }

  const text = (h) => h.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim()

  const mTitle = html.match(/<title>([^<]*)<\/title>/)
  const full = mTitle ? text(mTitle[1]) : ''
  const title = full.replace(/\s*[—-]\s*The Movie Database.*$/i, '').replace(/\s*\(\d{4}\)\s*$/, '').trim()
  const year = (full.match(/\((\d{4})\)/) || [])[1] || YEAR
  const premiered = (html.match(/<span class="release">\s*([\d-]{10})/m) || [])[1] || ''
  const rt = html.match(/<span class="runtime">\s*(?:(\d+)h)?\s*(?:(\d+)m)?\s*<\/span>/)
  const runtime = rt && (rt[1] || rt[2]) ? (Number(rt[1] || 0) * 60 + Number(rt[2] || 0)) : ''
  const ov = html.match(/<div class="overview"[^>]*>\s*<p>([\s\S]*?)<\/p>/)
  const plot = ov ? text(ov[1]) : ''
  return { ok: true, title: title || TITLE, year, premiered, runtime, plot }
}

const buildNfo = (meta) => `<?xml version="1.0" encoding="UTF-8"?>
<movie>
  <title>${escapeXml(meta.title)}</title>
  <originaltitle>${escapeXml(meta.title)}</originaltitle>
  <year>${escapeXml(meta.year)}</year>
${meta.premiered ? `  <premiered>${meta.premiered}</premiered>\n` : ''}${meta.runtime ? `  <runtime>${meta.runtime}</runtime>\n` : ''}  <uniqueid type="tmdb" default="true">${escapeXml(TMDB)}</uniqueid>
${meta.plot ? `  <plot>${escapeXml(meta.plot)}</plot>\n` : ''}</movie>
`

const bdussClient = () => {
  const cfg = readPluginConfig('dsh-baidu-netdisk', {})
  const baidu = new BaiduClient({
    bduss: cfg.bduss || '',
    stoken: cfg.stoken || '',
    timeoutMs: Math.min(Math.max(Number(cfg.timeoutMs) || 60000, 5000), 120000),
    retries: 3,
  })
  if (!baidu.configured) throw new Error('插件里没有配置 BDUSS，无法转存')
  return baidu
}

/** 从分享里挑一个视频文件。 */
const pickVideo = (files) => {
  const vids = files.filter((f) => !f.isDir && VIDEO_RE.test(f.name))
  if (!vids.length) return null
  if (PICK === 'largest') return vids.sort((a, b) => b.size - a.size)[0]
  return vids.find((f) => f.name.includes(PICK)) || null
}

console.log('=== 计划 ===')
console.log(`  电影      ${TITLE} (${YEAR})`)
console.log(`  网盘暂存  ${STAGING}`)
console.log(`  NAS 下载  ${STAGING_NAS}`)
console.log(`  媒体目录  ${MEDIA_DIR}`)
console.log(`  选片规则  ${PICK}`)
console.log(`  归位方式  ${COPY ? '复制（源保留）' : '移动（源删除，省一半空间）'}`)
console.log(`  清理暂存  ${CLEAN ? '是（同字节校验后删）' : '否'}`)
if (DRY) console.log('\n(dry-run，不做任何改动)')

let srcFile = null

// 1/5 选片 + 转存
if (SKIP_TRANSFER) {
  console.log('\n=== 1/5 选片 + 转存 ===\n   已跳过（--skip-transfer）')
} else {
  console.log('\n=== 1/5 选片 + 转存 ===')
  const baidu = bdussClient()
  const info = await baidu.shareInfo(SHARE, PWD, SHARE_SUBDIR)
  if (!info?.files?.length) {
    console.error('   分享里没有文件（可能已失效，或需要 --share-subdir 指定子目录）')
    process.exit(1)
  }
  srcFile = pickVideo(info.files)
  if (!srcFile) {
    console.error(`   分享里没有匹配的视频文件（规则：${PICK}）`)
    console.error(`   可选：${info.files.map((f) => `${f.name} ${gb(f.size)}`).join(' | ')}`)
    process.exit(1)
  }
  console.log(`   选中 ${srcFile.name}  ${gb(srcFile.size)}`)

  if (DRY) {
    console.log('   (dry-run，不转存)')
  } else {
  const bdstoken = await baidu.getBdstoken()
  await baidu.ensureDir(STAGING, bdstoken)
  const res = await baidu.transfer({
    shareid: info.shareid,
    uk: info.uk,
    fsIds: [srcFile.fsId],
    toPath: STAGING,
    sekey: info.sekey || '',
    bdstoken,
  })
  if ((res?.errno ?? 0) !== 0) {
    console.error(`   转存失败：errno=${res?.errno}（可能空间不足或分享失效）`)
    process.exit(1)
  }
  console.log('   转存完成')
  }
}

let target = null

// 2/5 等同步
console.log('\n=== 2/5 等待同步 ===')
if (DRY) {
  console.log('   (dry-run，跳过)')
} else {
  const nas = await createNas()
  const startedAt = Date.now()
  const t0 = Date.now()
  for (;;) {
    const files = await nas.ls(STAGING_NAS).catch(() => [])
    const downloading = files.filter((f) => isDownloading(f.name))
    const candidates = files.filter((f) => !isDownloading(f.name) && VIDEO_RE.test(f.name))
    const hit = srcFile
      ? candidates.find((f) => f.name === srcFile.name)
      : candidates.sort((a, b) => b.size - a.size)[0]
    const totalBytes = downloading.reduce((s, f) => s + (Number(f.size) || 0), 0)
    const elapsed = Math.round((Date.now() - startedAt) / 60000)

    const wantSize = srcFile ? Number(srcFile.size) : EXPECT_SIZE
    if (hit && (!wantSize || Number(hit.size) === wantSize)) {
      console.log(`[${new Date().toLocaleTimeString('zh-CN')}] ✅ 已就绪：${hit.name} ${gb(hit.size)}（耗时 ${elapsed} 分钟）`)
      target = hit
      break
    }
    console.log(`[${new Date().toLocaleTimeString('zh-CN')}] 未就绪｜下载中 ${downloading.length} 个（已收 ${gb(totalBytes)}）｜已等 ${elapsed} 分钟`)
    if (Date.now() - startedAt > TIMEOUT) {
      console.error(`\n⚠️ 等待超时（${TIMEOUT / 60000} 分钟）。网盘侧已转存到 ${STAGING}，可稍后加 --skip-transfer 续跑。`)
      process.exit(2)
    }
    await new Promise((r) => setTimeout(r, INTERVAL))
  }
}

if (DRY) {
  console.log('\n(dry-run 结束)')
  process.exit(0)
}

// 3/5 归位改名
console.log('\n=== 3/5 归位入库 ===')
const nas = await createNas()
const tag = TAG || qualityTag(target.name)
const ext = (target.name.match(/\.[a-z0-9]+$/i) || ['.mkv'])[0].toLowerCase()
const finalName = `${DIR_NAME}${tag ? ` [${tag}]` : ''}${ext}`
const finalPath = `${MEDIA_DIR}/${finalName}`
const srcPath = `${STAGING_NAS}/${target.name}`

const dirOk = await nas.ensureDir(MEDIA_DIR)
if (!dirOk.ok) {
  console.error(`   建目录失败：${dirOk.error}`)
  process.exit(1)
}

if (await nas.exists(finalPath)) {
  console.log(`   已存在，跳过：${finalName}`)
} else {
  // CpMovePath 的 dst 必须是**目录**：传完整文件路径会被 NAS 拒成
  // "Insufficient permissions"（看起来像权限问题，其实是参数语义）。
  // 先落到目录里的原名，再原地 rename 成规范名。
  let r = COPY ? await nas.copy(srcPath, MEDIA_DIR) : await nas.move(srcPath, MEDIA_DIR)
  // 跨共享目录（Downloads → 影视）的 rename 也可能被同样的话术拒掉，
  // 那就退化成复制，暂存稍后由 5/5 校验字节数后清掉。
  if (!r.ok && !COPY && /insufficient permissions/i.test(String(r.error))) {
    console.log('   ⚠️ 移动被拒（跨共享目录不能 rename），改用复制')
    r = await nas.copy(srcPath, MEDIA_DIR)
    if (r.ok) COPY = true
  }
  if (!r.ok) {
    console.error(`   归位失败：${r.error}`)
    console.error('   源文件仍在暂存区，可重试')
    process.exit(1)
  }

  const landed = (await nas.ls(MEDIA_DIR)).find((f) => f.name === target.name)
  if (!landed) {
    console.error(`   ⚠️ 目标文件没出现（${target.name}），请手工检查`)
    process.exit(1)
  }
  if (Number(landed.size) !== Number(target.size)) {
    console.error(`   ⚠️ 字节数不一致：源 ${target.size} / 目标 ${landed.size}`)
    process.exit(1)
  }

  if (target.name !== finalName) {
    const rn = await nas.rename(MEDIA_DIR, target.name, finalName)
    if (!rn.ok) {
      console.error(`   ⚠️ 已入库但改名失败：${rn.error}（留在原名 ${target.name}）`)
      process.exit(1)
    }
  }
  console.log(`   ✅ ${target.name} → ${finalName}（${gb(target.size)}）`)
}

const after = (await nas.ls(MEDIA_DIR)).find((f) => f.name === finalName)
if (!after) {
  console.error('   ⚠️ 媒体库里找不到刚归位的文件，请手工检查')
  process.exit(1)
}
if (Number(after.size) !== Number(target.size)) {
  console.error(`   ⚠️ 体积不一致：暂存 ${target.size} / 媒体库 ${after.size}，请手工检查`)
  process.exit(1)
}

// 4/5 写 movie.nfo
console.log('\n=== 4/5 写 movie.nfo ===')
if (!TMDB) {
  console.log('   跳过（没给 --tmdb）')
} else {
  const meta = fetchMovieMeta(TMDB)
  if (!meta.ok) {
    console.log(`   跳过：${meta.error}`)
  } else {
    const w = await nas.createFile(`${MEDIA_DIR}/movie.nfo`, buildNfo(meta))
    if (!w.ok) console.log(`   写入失败：${w.error}`)
    else console.log(`   ✅ movie.nfo（${meta.title} ${meta.year}${meta.runtime ? ` · ${meta.runtime} 分钟` : ''}，tmdb ${TMDB}）`)
  }
}

// 5/5 清暂存
console.log('\n=== 5/5 清理暂存 ===')
if (!CLEAN) {
  console.log('   跳过（加 --clean 启用）')
} else {
  const files = await nas.ls(STAGING_NAS)
  let removed = 0
  let freed = 0
  let kept = 0
  for (const f of files) {
    if (isDownloading(f.name)) continue
    // 只清「已进媒体库且同字节」的文件——体积对不上一律保留
    const same = Number(f.size) === Number(after.size) && VIDEO_RE.test(f.name)
    if (!same) { kept++; continue }
    const d = await nas.del(`${STAGING_NAS}/${f.name}`)
    if (d.ok) {
      console.log(`   ✅ 已删除 ${f.name}（${gb(f.size)}）`)
      removed++
      freed += Number(f.size) || 0
    } else {
      console.log(`   ⚠️ 删除失败 ${f.name}：${d.error}`)
      kept++
    }
  }
  console.log(`   删除 ${removed} 个，保留 ${kept} 个，释放 ${gb(freed)}`)
}

console.log('\n✅ 完成')
